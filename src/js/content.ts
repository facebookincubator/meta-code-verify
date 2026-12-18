/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import './globals';

import {STATES, Origin, ORIGIN_TYPE, MANIFEST_TIMEOUT} from './config';

import {checkDocumentCSPHeaders} from './content/checkDocumentCSPHeaders';
import {scanForCSPEvalReportViolations} from './content/checkCSPForEvals';
import {
  getCurrentOrigin,
  setCurrentOrigin,
  updateCurrentState,
  invalidateAndThrow,
} from './content/updateCurrentState';
import {parseFailedJSON} from './content/parseFailedJSON';
import isPathnameExcluded from './content/isPathNameExcluded';
import doesWorkerUrlConformToCSP from './content/doesWorkerUrlConformToCSP';
import {checkWorkerEndpointCSP} from './content/checkWorkerEndpointCSP';
import sendMessageToBackground, {
  MESSAGE_TYPE as BACKGROUND_MESSAGE_TYPE,
  type Message as BackgroundMessage,
} from './shared/sendMessageToBackground';
import {
  MESSAGE_TYPE as CONTENT_MESSAGE_TYPE,
  type Message as ContentMessage,
} from './shared/sendMessageToContent';
import {pushToOrCreateArrayInMap} from './shared/nestedDataHelpers';
import {asyncThrottle} from './shared/asyncThrottle';
import {downloadSrc, processSrc} from './content/sourceUtils';
import {hasVaryServiceWorkerHeader} from './content/hasVaryServiceWorkerHeader';
import {
  isLocalDocument,
  isSameDomainAsTopWindow,
  isTopWindow,
} from './content/iFrameUtils';
import {getTagIdentifier} from './content/getTagIdentifier';
import {
  BOTH,
  ensureManifestWasOrWillBeLoaded,
  getManifestKey,
  getManifestTypes,
  getManifestVersionAndTypeFromNode,
  tryToGetManifestVersionAndTypeFromNode,
} from './content/manifestUtils';
import {scanForCSSNeedingManualInspection} from './content/manualCSSInspector';

type ContentScriptConfig = {
  checkLoggedInFromCookie: boolean;
  excludedPathnames: Array<RegExp>;
};

let originConfig: ContentScriptConfig | null = null;

export const UNINITIALIZED = 'UNINITIALIZED';
let currentFilterType = UNINITIALIZED;
// Map<version, Array<TagDetails>>
export const FOUND_ELEMENTS = new Map<string, Array<TagDetails>>([
  [UNINITIALIZED, []],
]);
const ALL_FOUND_TAGS_URLS = new Set<string>();
export const FOUND_MANIFEST_VERSIONS = new Set<string>();
// The keys (version and type) of the manifests the background validated.
const LOADED_MANIFESTS = new Set<string>();

export type TagDetails =
  | {
      otherType: string;
      src: string;
      isServiceWorker?: boolean;
      type: 'script';
    }
  | {
      otherType: string;
      href: string;
      type: 'link';
    }
  | {
      otherType: string;
      tag: HTMLStyleElement;
      type: 'style';
    }
  | {
      otherType: string;
      tag: HTMLScriptElement;
      type: 'inline_script';
    };

let manifestTimeoutID: number | null = null;

export type RawManifestOtherHashes = {
  combined_hash: string;
  longtail: string;
  main: string;
};
type RawManifest = {
  manifest: Array<string>;
  manifest_hashes: RawManifestOtherHashes;
  leaves: Array<string>;
  root: string;
  version: string;
};

// Records a manifest the page uses, and files the elements found so far
// without a version under it.
function recordManifestVersion(version: string, otherType: string): void {
  // If this is the first manifest we've found, start processing scripts for
  // that type. If we have encountered a second manifest, we can assume both
  // main and longtail manifests are present.
  if (currentFilterType === UNINITIALIZED) {
    currentFilterType = otherType;
  } else {
    currentFilterType = BOTH;
  }

  // now that we know the actual version of the scripts, transfer the ones we know about.
  // also set the correct manifest type, "otherType" for already collected scripts
  const foundElementsWithoutVersion = FOUND_ELEMENTS.get(UNINITIALIZED);
  if (foundElementsWithoutVersion) {
    const elementsWithUpdatedType = foundElementsWithoutVersion.map(
      element => ({
        ...element,
        otherType: currentFilterType,
      }),
    );

    FOUND_ELEMENTS.set(version, [
      ...elementsWithUpdatedType,
      ...(FOUND_ELEMENTS.get(version) ?? []),
    ]);
    FOUND_ELEMENTS.delete(UNINITIALIZED);
  } else if (!FOUND_ELEMENTS.has(version)) {
    // New version is being loaded in
    FOUND_ELEMENTS.set(version, []);
  }
}

// Records a manifest the background has validated, and starts checking the
// elements of its version.
function markManifestLoaded(version: string, otherType: string): void {
  if (manifestTimeoutID != null) {
    clearTimeout(manifestTimeoutID);
    manifestTimeoutID = null;
  }
  FOUND_MANIFEST_VERSIONS.add(version);
  LOADED_MANIFESTS.add(getManifestKey(version, otherType));
  processFoundElements();
}

const REQUESTED_MANIFESTS = new Set<string>();

// Frames that don't load their own manifest wait for the background to
// validate each manifest their elements need. A frame that loads it (usually
// the top window) sends it for validation.
async function waitForManifest(
  version: string,
  otherType: string,
): Promise<void> {
  const key = getManifestKey(version, otherType);
  if (REQUESTED_MANIFESTS.has(key)) {
    return;
  }
  REQUESTED_MANIFESTS.add(key);
  const loaded = await sendMessageToBackground({
    type: BACKGROUND_MESSAGE_TYPE.WAIT_FOR_MANIFEST,
    origin: getCurrentOrigin(),
    version,
    otherType,
  }).then(
    response => response.loaded,
    () => false,
  );
  if (loaded) {
    recordManifestVersion(version, otherType);
    markManifestLoaded(version, otherType);
  } else {
    updateCurrentState(
      STATES.INVALID,
      `Manifest ${version}_${otherType} was not loaded`,
    );
  }
}

async function handleManifestNode(
  manifestNode: HTMLScriptElement,
): Promise<void> {
  if (manifestNode.getAttribute('type') !== 'application/json') {
    updateCurrentState(STATES.INVALID, 'Manifest script type is invalid');
    return;
  }

  let rawManifest: RawManifest | null = null;
  // Only a document/doctype can have textContent as null
  const manifestNodeTextContent = manifestNode.textContent ?? '';
  try {
    rawManifest = JSON.parse(manifestNodeTextContent);
  } catch {
    parseFailedJSON(manifestNode, 5000, () => handleManifestNode(manifestNode));
    return;
  }

  if (rawManifest == null || typeof rawManifest !== 'object') {
    invalidateAndThrow('Manifest is null');
  }

  const leaves = rawManifest.manifest;
  const otherHashes = rawManifest.manifest_hashes;
  const roothash = otherHashes.combined_hash;

  let otherType = '';
  let version = '';

  const maybeManifestType = manifestNode.getAttribute('data-manifest-type');
  if (maybeManifestType === null) {
    updateCurrentState(
      STATES.INVALID,
      'manifest is missing `data-manifest-type` prop',
    );
  } else {
    otherType = maybeManifestType;
  }

  const maybeManifestRev = manifestNode.getAttribute('data-manifest-rev');
  if (maybeManifestRev === null) {
    updateCurrentState(
      STATES.INVALID,
      'manifest is missing `data-manifest-rev` prop',
    );
  } else {
    version = maybeManifestRev;
  }

  const messagePayload: BackgroundMessage = {
    type: BACKGROUND_MESSAGE_TYPE.LOAD_COMPANY_MANIFEST,
    leaves,
    origin: getCurrentOrigin(),
    otherType,
    otherHashes: otherHashes,
    rootHash: roothash,
    workaround: manifestNode.innerHTML,
    version,
  };

  recordManifestVersion(version, otherType);

  const response = await sendMessageToBackground(messagePayload);
  // then start processing its JS/CSS
  if (response.valid) {
    markManifestLoaded(version, otherType);
  } else {
    if (response.reason === 'UNKNOWN_ENDPOINT_ISSUE') {
      updateCurrentState(STATES.TIMEOUT);
      return;
    }
    updateCurrentState(STATES.INVALID);
  }
}

function hasOwnManifest(): boolean {
  return (
    isTopWindow() || (!isSameDomainAsTopWindow() && !startedAsLocalDocument)
  );
}

export async function processFoundElementsForVersion(
  version: string,
): Promise<boolean> {
  // See if we have the manifest yet. Top-level window and X-Origin frames load
  // their own manifest; other frames wait for the background to validate it
  // (see waitForManifest).
  if (!FOUND_MANIFEST_VERSIONS.has(version)) {
    return false;
  }

  const elementsForVersion = FOUND_ELEMENTS.get(version) ?? [];
  const elements = elementsForVersion.splice(0).filter(element => {
    if (
      element.otherType === currentFilterType ||
      [BOTH, UNINITIALIZED].includes(currentFilterType)
    ) {
      return true;
    } else {
      elementsForVersion.push(element);
    }
  });
  let allElementsAreValid = true;
  for (const element of elements) {
    const response = await processSrc(element, version);
    const tagIdentifier = getTagIdentifier(element);

    if (!response.valid) {
      allElementsAreValid = false;
      updateCurrentState(STATES.INVALID, `Invalid Tag ${tagIdentifier}`);
    }
    sendMessageToBackground({
      type: BACKGROUND_MESSAGE_TYPE.DEBUG,
      log:
        'processed SRC response is ' +
        JSON.stringify(response).substring(0, 500),
      src: tagIdentifier,
    });
  }

  return allElementsAreValid;
}

export const processFoundElements = asyncThrottle(async (): Promise<void> => {
  const noElementsArePending = (): boolean =>
    Array.from(FOUND_ELEMENTS.values()).every(
      elements => elements.length === 0,
    );

  // We're not waiting on a manifest, and we don't have any tags to check
  if (!hasOwnManifest() && noElementsArePending()) {
    updateCurrentState(STATES.VALID);
    return;
  }

  const processingResults = await Promise.all(
    Array.from(FOUND_ELEMENTS.keys(), version =>
      processFoundElementsForVersion(version),
    ),
  );

  if (processingResults.every(Boolean) && noElementsArePending()) {
    updateCurrentState(STATES.VALID);
  }
}, 3000);

function addFoundElement(version: string, element: TagDetails): void {
  ensureManifestWasOrWillBeLoaded(LOADED_MANIFESTS, version, element.otherType);
  pushToOrCreateArrayInMap(FOUND_ELEMENTS, version, element);
  if (!hasOwnManifest()) {
    getManifestTypes(element.otherType).forEach(otherType =>
      waitForManifest(version, otherType),
    );
  }
  processFoundElements();
}

function handleScriptNode(scriptNode: HTMLScriptElement): void {
  const [version, otherType] = getManifestVersionAndTypeFromNode(scriptNode);
  ALL_FOUND_TAGS_URLS.add(scriptNode.src);
  addFoundElement(version, {
    src: scriptNode.src,
    otherType,
    type: 'script',
  });
  updateCurrentState(STATES.PROCESSING);
}

function handleStyleNode(style: HTMLStyleElement): void {
  const versionAndOtherType = tryToGetManifestVersionAndTypeFromNode(style);
  if (versionAndOtherType == null) {
    // Will be handled by manualCSSInspector
    return;
  }
  const [version, otherType] = versionAndOtherType;
  addFoundElement(version, {
    tag: style,
    otherType: otherType,
    type: 'style',
  });
  updateCurrentState(STATES.PROCESSING);
}

function handleInlineScriptNode(script: HTMLScriptElement): void {
  const [version, otherType] = getManifestVersionAndTypeFromNode(script);
  addFoundElement(version, {
    tag: script,
    otherType,
    type: 'inline_script',
  });
  updateCurrentState(STATES.PROCESSING);
}

function handleLinkNode(link: HTMLLinkElement): void {
  const [version, otherType] = getManifestVersionAndTypeFromNode(link);
  ALL_FOUND_TAGS_URLS.add(link.href);
  addFoundElement(version, {
    href: link.href,
    otherType,
    type: 'link',
  });
  updateCurrentState(STATES.PROCESSING);
}

export function storeFoundElement(element: HTMLElement): void {
  // check if it's the manifest node
  if (
    hasOwnManifest() &&
    (element.id === 'binary-transparency-manifest' ||
      element.getAttribute('name') === 'binary-transparency-manifest')
  ) {
    handleManifestNode(element as HTMLScriptElement);
    return;
  }

  // Only a document/doctype can have textContent as null
  const nodeTextContent = element.textContent ?? '';
  if (element.getAttribute('type') === 'application/json') {
    try {
      JSON.parse(nodeTextContent);
    } catch {
      parseFailedJSON(element, 1500);
    }
    return;
  }

  if (element.nodeName.toLowerCase() === 'script') {
    const script = element as HTMLScriptElement;
    if (
      script.src != null &&
      script.src !== '' &&
      script.src.indexOf('blob:') === 0
    ) {
      // TODO: try to process the blob. For now, flag as warning.
      updateCurrentState(STATES.INVALID, 'blob: src');
      return;
    }
    if (script.src !== '') {
      handleScriptNode(script);
    } else if (script.innerHTML !== '') {
      handleInlineScriptNode(script);
    }
  } else if (element.nodeName.toLowerCase() === 'style') {
    const style = element as HTMLStyleElement;
    if (style.innerHTML !== '') {
      handleStyleNode(style);
    }
  } else if (element.nodeName.toLowerCase() === 'link') {
    handleLinkNode(element as HTMLLinkElement);
  }
}

export function hasInvalidScriptsOrStyles(scriptNodeMaybe: Node): void {
  // if not an HTMLElement ignore it!
  if (scriptNodeMaybe.nodeType !== Node.ELEMENT_NODE) {
    return;
  }

  const nodeName = scriptNodeMaybe.nodeName.toLowerCase();

  if (
    nodeName === 'script' ||
    nodeName === 'style' ||
    (nodeName === 'link' &&
      (scriptNodeMaybe as HTMLElement).getAttribute('rel') == 'stylesheet')
  ) {
    storeFoundElement(scriptNodeMaybe as HTMLElement);
  } else if (scriptNodeMaybe.childNodes.length > 0) {
    scriptNodeMaybe.childNodes.forEach(childNode => {
      hasInvalidScriptsOrStyles(childNode);
    });
  }
}

export function scanForScriptsAndStyles(): void {
  const allElements = document.querySelectorAll(
    'script,style,link[rel="stylesheet"]',
  );
  Array.from(allElements).forEach(element => {
    storeFoundElement(element as HTMLElement);
  });

  try {
    // track any new tags that get loaded in
    const mutationObserver = new MutationObserver(mutationsList => {
      mutationsList.forEach(mutation => {
        if (mutation.type === 'childList') {
          Array.from(mutation.addedNodes).forEach(node => {
            // Code within a script or style tag has changed
            const targetNodeName = mutation.target.nodeName.toLocaleLowerCase();
            if (
              node.nodeType === Node.TEXT_NODE &&
              (targetNodeName === 'script' || targetNodeName === 'style')
            ) {
              hasInvalidScriptsOrStyles(mutation.target);
            } else {
              hasInvalidScriptsOrStyles(node);
            }
          });
        }
      });
    });

    mutationObserver.observe(document, {
      attributes: true,
      childList: true,
      subtree: true,
    });
  } catch {
    updateCurrentState(STATES.INVALID, 'unknown');
  }
}

let isUserLoggedIn = false;
let startedAsLocalDocument = false;
let allowedWorkerCSPs: Array<Set<string>> = [];

export async function startFor(
  origin: Origin,
  config: ContentScriptConfig,
): Promise<void> {
  originConfig = config;
  setCurrentOrigin(origin);
  // Documents a page creates (about:blank, about:srcdoc, blob: and data:) have
  // no response headers. They inherit the CSP of the page that created them,
  // which that page's frame checks. Decide this before any page script runs:
  // writing to an about:blank document with document.open() gives it its
  // creator's URL.
  startedAsLocalDocument = isLocalDocument();
  (async () => {
    const resp = await sendMessageToBackground({
      type: BACKGROUND_MESSAGE_TYPE.CONTENT_SCRIPT_START,
      origin,
    });
    if (!resp.success) {
      invalidateAndThrow('Invalid CONTENT_SCRIPT_START response');
    }

    if (startedAsLocalDocument) {
      return;
    }

    if (!resp.cspHeaders) {
      invalidateAndThrow(
        'Expected CSP Headers in CONTENT_SCRIPT_START response',
      );
    }
    allowedWorkerCSPs = checkDocumentCSPHeaders(
      resp.cspHeaders,
      resp.cspReportHeaders,
      getCurrentOrigin(),
    );
  })();

  if (startedAsLocalDocument) {
    if (isTopWindow()) {
      // A popup is in its own tab, where no frame checks the CSP it inherits.
      // When a page navigates its own tab to one of these documents, the
      // headers the background has for the tab come from the page the tab
      // showed before, which may not be the one that created the document.
      updateCurrentState(
        STATES.INVALID,
        'Top-level document without CSP headers of its own',
      );
      return;
    }
    // Eval reports still fire on this document, and its CSP isn't known here,
    // so watch for them from the start.
    scanForCSPEvalReportViolations();
  }

  if (isPathnameExcluded(originConfig.excludedPathnames)) {
    updateCurrentState(STATES.IGNORE);
    return;
  }
  if (originConfig.checkLoggedInFromCookie) {
    // ds_user_id / c_user contains the user id of the user logged in
    const cookieName =
      origin === ORIGIN_TYPE.INSTAGRAM ? 'ds_user_id' : 'c_user';
    const cookies = document.cookie.split(';');
    cookies.forEach(cookie => {
      const pair = cookie.split('=');
      if (pair[0].indexOf(cookieName) >= 0) {
        isUserLoggedIn = true;
      }
    });
  } else {
    // only doing this check for FB, MSGR, and IG
    isUserLoggedIn = true;
  }
  if (isUserLoggedIn) {
    updateCurrentState(STATES.PROCESSING);
    scanForScriptsAndStyles();
    scanForCSSNeedingManualInspection();
    if (hasOwnManifest() && manifestTimeoutID == null) {
      manifestTimeoutID = window.setTimeout(() => {
        // Manifest failed to load, flag a warning to the user.
        updateCurrentState(STATES.TIMEOUT);
      }, MANIFEST_TIMEOUT);
    }
    processFoundElements();
  }
}

chrome.runtime.onMessage.addListener((message: ContentMessage) => {
  switch (message.type) {
    case CONTENT_MESSAGE_TYPE.DOWNLOAD_SOURCE: {
      downloadSrc();
      return;
    }
    case CONTENT_MESSAGE_TYPE.NOCACHE_HEADER_FOUND: {
      updateCurrentState(
        STATES.INVALID,
        `Detected uncached script/style ${message.uncachedUrl}`,
      );
      return;
    }
    case CONTENT_MESSAGE_TYPE.CHECK_IF_SCRIPT_WAS_PROCESSED: {
      if (isUserLoggedIn && !ALL_FOUND_TAGS_URLS.has(message.response.url)) {
        const resourceURL = new URL(message.response.url);
        if (startedAsLocalDocument && resourceURL.origin === window.origin) {
          // This may be a worker, and checking a worker's CSP needs the
          // document's own CSP headers, which these documents don't have.
          // Workers are same-origin, so other scripts are checked below.
          updateCurrentState(
            STATES.INVALID,
            `Script loaded from a frame without CSP headers of its own ${message.response.url}`,
          );
          return;
        }
        const hostname = window.location.hostname;
        if (resourceURL.hostname === hostname) {
          // This can potentially be a worker, check if CSPs allow it as a
          // worker
          if (
            allowedWorkerCSPs.every(csp =>
              doesWorkerUrlConformToCSP(csp, resourceURL.toString()),
            )
          ) {
            // This might be a worker, ensure it's CSP headers are valid
            checkWorkerEndpointCSP(
              message.response,
              allowedWorkerCSPs,
              getCurrentOrigin(),
            );
          }
        }
        sendMessageToBackground({
          type: BACKGROUND_MESSAGE_TYPE.DEBUG,
          log: `Tab is processing ${message.response.url}`,
        });
        ALL_FOUND_TAGS_URLS.add(message.response.url);
        const uninitializedScripts = FOUND_ELEMENTS.get(
          FOUND_ELEMENTS.keys().next().value!,
        );
        if (uninitializedScripts) {
          uninitializedScripts.push({
            src: message.response.url,
            otherType: currentFilterType,
            isServiceWorker: hasVaryServiceWorkerHeader(message.response),
            type: 'script',
          });
          processFoundElements();
        }
        if (!hasOwnManifest() && FOUND_MANIFEST_VERSIONS.size === 0) {
          // This frame checks the script once a manifest its elements need
          // has loaded. Report it if none does.
          const url = message.response.url;
          window.setTimeout(() => {
            if (FOUND_MANIFEST_VERSIONS.size === 0) {
              updateCurrentState(STATES.INVALID, `Unchecked script ${url}`);
            }
          }, MANIFEST_TIMEOUT);
        }
        updateCurrentState(STATES.PROCESSING);
      }
      return;
    }
    case CONTENT_MESSAGE_TYPE.SNIFFABLE_MIME_TYPE_RESOURCE: {
      updateCurrentState(
        STATES.INVALID,
        `Sniffable MIME type resource: ${message.src}`,
      );
      return;
    }
    case CONTENT_MESSAGE_TYPE.DOWNLOAD_RELEASE_SOURCE: {
      for (const key of FOUND_ELEMENTS.keys()) {
        if (key !== 'UNINITIALIZED') {
          window.open(
            `https://www.facebook.com/btarchive/${key}/${getCurrentOrigin().toLowerCase()}`,
            '_blank',
            'noopener,noreferrer',
          );
        }
      }
      return;
    }
    default: {
      const _exhaustiveCheck: never = message;
      return _exhaustiveCheck;
    }
  }
});

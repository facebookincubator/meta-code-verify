/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {invalidateAndThrow} from './updateCurrentState';
import {MANIFEST_TIMEOUT, STATES} from '../config';
import {updateCurrentState} from './updateCurrentState';

export const BOTH = 'BOTH';

export function getManifestVersionAndTypeFromNode(
  element: HTMLElement,
): [string, string] {
  const versionAndType = tryToGetManifestVersionAndTypeFromNode(element);

  if (!versionAndType) {
    invalidateAndThrow(
      `Missing manifest data attribute or invalid version/type on attribute`,
    );
  }

  return versionAndType;
}

export function tryToGetManifestVersionAndTypeFromNode(
  element: HTMLElement,
): [string, string] | null {
  const dataBtManifest = element.getAttribute('data-btmanifest');
  if (dataBtManifest == null) {
    return null;
  }

  // Scripts may contain packages from both main and longtail manifests,
  // e.g. "1009592080_main,1009592080_longtail"
  const [manifest1, manifest2] = dataBtManifest.split(',');

  // If this scripts contains packages from both main and longtail manifests
  // then require both manifests to be loaded before processing this script,
  // otherwise use the single type specified.
  const otherType = manifest2 ? BOTH : manifest1.split('_')[1];

  // It is safe to assume a script will not contain packages from different
  // versions, so we can use the first manifest version as the script version.
  const version = manifest1.split('_')[0];

  if (!version || !otherType) {
    return null;
  }

  return [version, otherType];
}

// The manifests ("main", "longtail" or both) an element of this type needs.
export function getManifestTypes(otherType: string): Array<string> {
  return otherType === BOTH ? ['main', 'longtail'] : [otherType];
}

export function getManifestKey(version: string, otherType: string): string {
  return `${version}_${otherType}`;
}

// Reports an element if a manifest it needs isn't loaded in time.
// `loadedManifests` holds the keys of the loaded manifests.
export function ensureManifestWasOrWillBeLoaded(
  loadedManifests: Set<string>,
  version: string,
  otherType: string,
): void {
  const isLoaded = () =>
    getManifestTypes(otherType).every(type =>
      loadedManifests.has(getManifestKey(version, type)),
    );
  if (isLoaded()) {
    return;
  }
  setTimeout(() => {
    if (!isLoaded()) {
      updateCurrentState(
        STATES.INVALID,
        `Detected script from manifest ${getManifestKey(version, otherType)} that has not been loaded`,
      );
    }
  }, MANIFEST_TIMEOUT);
}

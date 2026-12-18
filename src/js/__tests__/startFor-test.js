/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

'use strict';

import {jest} from '@jest/globals';
import {STATES} from '../config';
import {MESSAGE_TYPE} from '../shared/sendMessageToBackground';

const iFrameUtils = {
  isBlankChildFrame: jest.fn(),
  isSameDomainAsTopWindow: jest.fn(),
  isTopWindow: jest.fn(),
};
jest.mock('../content/iFrameUtils', () => iFrameUtils);

const csp = {checkDocumentCSPHeaders: jest.fn(() => [])};
jest.mock('../content/checkDocumentCSPHeaders', () => csp);

// jsdom doesn't implement adoptedStyleSheets, which the CSS inspector reads.
document.adoptedStyleSheets = [];

// Each test starts a new content script. Keep track of their observers, so
// earlier ones stop reacting to the document of later tests.
const observers = [];
window.MutationObserver = class extends window.MutationObserver {
  constructor(callback) {
    super(callback);
    observers.push(this);
  }
};

const reportedStates = () =>
  window.chrome.runtime.sendMessage.mock.calls
    .map(([message]) => message)
    .filter(message => message.type === MESSAGE_TYPE.UPDATE_STATE)
    .map(message => message.state);

describe('startFor', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers();
    window.chrome.runtime.sendMessage = jest.fn();
    iFrameUtils.isBlankChildFrame.mockReturnValue(false);
    csp.checkDocumentCSPHeaders.mockClear();
  });

  afterEach(() => {
    jest.useRealTimers();
    observers.splice(0).forEach(observer => observer.disconnect());
    document.body.innerHTML = '';
  });

  describe('in a frame without its own manifest', () => {
    // Starts a same-origin child frame, which doesn't load its own manifest,
    // with `html` as its body. The background answers a manifest request with
    // `manifests[version_type]` (true or false), or never if it's missing.
    // Returns the content script's message listener and the requests still
    // waiting for an answer.
    async function startChildFrame(
      manifests,
      {html = '<script data-btmanifest="123_main">verified()</script>'} = {},
    ) {
      const waitingRequests = [];
      document.body.innerHTML = html;
      window.chrome.runtime.sendMessage = jest.fn((message, respond) => {
        if (message.type === MESSAGE_TYPE.CONTENT_SCRIPT_START) {
          respond({success: true, cspHeaders: []});
        } else if (message.type === MESSAGE_TYPE.WAIT_FOR_MANIFEST) {
          const loaded = manifests[`${message.version}_${message.otherType}`];
          if (loaded == null) {
            waitingRequests.push(() => respond({loaded: true}));
          } else {
            respond({loaded});
          }
        } else if (message.type === MESSAGE_TYPE.RAW_SRC) {
          respond({valid: true});
        }
      });
      iFrameUtils.isTopWindow.mockReturnValue(false);
      iFrameUtils.isSameDomainAsTopWindow.mockReturnValue(true);
      const {startFor} = await import('../content');
      await startFor('FACEBOOK', {
        checkLoggedInFromCookie: false,
        excludedPathnames: [],
      });
      await jest.advanceTimersByTimeAsync(0);
      return {
        onMessage:
          window.chrome.runtime.onMessage.addListener.mock.calls.at(-1)[0],
        waitingRequests,
      };
    }

    const checkedVersions = () =>
      window.chrome.runtime.sendMessage.mock.calls
        .map(([message]) => message)
        .filter(message => message.type === MESSAGE_TYPE.RAW_SRC)
        .map(message => message.version);

    const requestedManifests = () =>
      window.chrome.runtime.sendMessage.mock.calls
        .map(([message]) => message)
        .filter(message => message.type === MESSAGE_TYPE.WAIT_FOR_MANIFEST)
        .map(message => `${message.version}_${message.otherType}`);

    it('waits for the manifest to be validated before checking scripts', async () => {
      const {waitingRequests} = await startChildFrame({});
      await jest.advanceTimersByTimeAsync(5000);
      expect(checkedVersions()).toEqual([]);

      waitingRequests.forEach(respond => respond());
      await jest.advanceTimersByTimeAsync(5000);

      expect(checkedVersions()).toEqual(['123']);
    });

    it('waits for both manifests of an element that needs both', async () => {
      const {waitingRequests} = await startChildFrame(
        {'123_main': true},
        {
          html: '<script data-btmanifest="123_main,123_longtail">verified()</script>',
        },
      );
      await jest.advanceTimersByTimeAsync(5000);
      expect(checkedVersions()).toEqual([]);

      waitingRequests.forEach(respond => respond());
      await jest.advanceTimersByTimeAsync(5000);

      expect(requestedManifests()).toEqual(['123_main', '123_longtail']);
      expect(checkedVersions()).toEqual(['123']);
    });

    it('stays valid after the manifest timeout once its scripts pass', async () => {
      await startChildFrame({'123_main': true});

      await jest.advanceTimersByTimeAsync(60000);

      expect(checkedVersions()).toEqual(['123']);
      expect(reportedStates()).toContain(STATES.VALID);
      expect(reportedStates()).not.toContain(STATES.INVALID);
    });

    it('reports its elements if their manifest is never loaded', async () => {
      await startChildFrame({'123_main': false});

      expect(reportedStates()).toContain(STATES.INVALID);
    });

    it('reports a script seen only as a network request if no manifest loads', async () => {
      const {onMessage} = await startChildFrame({}, {html: ''});

      onMessage({
        type: 'checkIfScriptWasProcessed',
        response: {
          url: 'https://static.xx.fbcdn.net/rsrc.php/x.js',
          responseHeaders: [],
        },
      });
      await jest.advanceTimersByTimeAsync(60000);

      expect(reportedStates()).toContain(STATES.INVALID);
    });
  });
});

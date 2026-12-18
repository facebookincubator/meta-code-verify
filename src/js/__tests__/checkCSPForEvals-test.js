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
import {scanForCSPEvalReportViolations} from '../content/checkCSPForEvals';
import {setCurrentOrigin} from '../content/updateCurrentState';

describe('eval report listener', () => {
  // The background answers the message sent before the extension fetches the
  // eval's source file: `respond` with chrome.runtime.lastError set to
  // `error`, if any.
  const answerBackground = error => {
    window.chrome.runtime.sendMessage = jest.fn((message, respond) => {
      if (message.type === MESSAGE_TYPE.UPDATED_CACHED_SCRIPT_URLS) {
        window.chrome.runtime.lastError = error;
        respond(error ? undefined : {success: true});
        window.chrome.runtime.lastError = undefined;
      }
    });
  };

  const reportEval = async () => {
    const report = new Event('securitypolicyviolation');
    Object.assign(report, {
      blockedURI: 'eval',
      disposition: 'report',
      sourceFile: 'about:srcdoc',
      lineNumber: 3,
    });
    document.dispatchEvent(report);
    await new Promise(resolve => setTimeout(resolve, 0));
  };

  const reportedStates = () =>
    window.chrome.runtime.sendMessage.mock.calls
      .map(([message]) => message)
      .filter(message => message.type === MESSAGE_TYPE.UPDATE_STATE)
      .map(message => message.state);

  beforeAll(() => {
    setCurrentOrigin('FACEBOOK');
    scanForCSPEvalReportViolations();
  });

  it("reports an eval whose source line can't be read", async () => {
    answerBackground();
    // Fetching an about:srcdoc document gives back no source to inspect.
    window.fetch = jest.fn(() => Promise.resolve({text: async () => ''}));

    await reportEval();

    expect(reportedStates()).toEqual([STATES.INVALID]);
  });

  it("reports an eval if the background can't be told about the fetch", async () => {
    answerBackground({message: 'The message port closed'});
    // A source line the listener would accept, if it got that far.
    window.fetch = jest.fn(() =>
      Promise.resolve({text: async () => '\n\nWebAssembly.compile(bytes);'}),
    );

    await reportEval();

    expect(reportedStates()).toEqual([STATES.INVALID]);
  });
});

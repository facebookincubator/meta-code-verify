/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

'use strict';

import {jest} from '@jest/globals';
import {STATES} from '../config';

jest.mock('../background/historyManager', () => ({
  upsertInvalidRecord: jest.fn(),
}));

let TabStateMachine;

beforeAll(async () => {
  window.chrome.runtime.getManifest = () => ({manifest_version: 3});
  window.chrome.action = {
    disable: jest.fn(),
    enable: jest.fn(),
    setIcon: jest.fn(),
    setPopup: jest.fn(),
  };
  ({default: TabStateMachine} = (
    await import('../background/tab_state_tracker/TabStateMachine')
  ).default);
});

describe('TabStateMachine', () => {
  it("turns invalid when a frame's first report is INVALID", () => {
    const tab = new TabStateMachine(1, 'FACEBOOK');
    tab.addFrameStateMachine(0);

    tab.updateStateForFrame(0, STATES.INVALID);

    expect(tab.getState()).toBe(STATES.INVALID);
  });

  it('is no longer valid when a later manifest cannot be looked up', () => {
    const tab = new TabStateMachine(1, 'FACEBOOK');
    tab.addFrameStateMachine(0);
    tab.updateStateForFrame(0, STATES.PROCESSING);
    tab.updateStateForFrame(0, STATES.VALID);

    tab.updateStateForFrame(0, STATES.TIMEOUT);

    expect(tab.getState()).toBe(STATES.TIMEOUT);
  });
});

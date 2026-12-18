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

let tracker;

beforeAll(async () => {
  window.chrome.runtime.getManifest = () => ({manifest_version: 3});
  window.chrome.action = {
    disable: jest.fn(),
    enable: jest.fn(),
    setIcon: jest.fn(),
    setPopup: jest.fn(),
  };
  window.chrome.tabs = {
    onRemoved: {addListener: jest.fn()},
    onReplaced: {addListener: jest.fn()},
  };
  tracker = await import('../background/tab_state_tracker/tabStateTracker');
});

describe('getPageInvalidator', () => {
  // The state the tab's popup was last set to show.
  const shownState = tabId =>
    new URL(
      window.chrome.action.setPopup.mock.calls
        .map(([details]) => details)
        .filter(details => details.tabId === tabId)
        .at(-1).popup,
      'https://example.com',
    ).searchParams.get('state');

  const loadPage = topFrame => {
    tracker.recordContentScriptStart(topFrame, 'FACEBOOK');
    tracker.updateContentScriptState(topFrame, STATES.PROCESSING, 'FACEBOOK');
  };

  it('marks the tab invalid while it shows the same page', () => {
    const topFrame = {tab: {id: 1}, frameId: 0};
    loadPage(topFrame);

    tracker.getPageInvalidator(topFrame)();

    expect(shownState(1)).toBe(STATES.INVALID);
  });

  it('leaves a page the tab loaded since alone', () => {
    const topFrame = {tab: {id: 2}, frameId: 0};
    loadPage(topFrame);
    const invalidate = tracker.getPageInvalidator(topFrame);
    loadPage(topFrame);

    invalidate();

    expect(shownState(2)).toBe(STATES.PROCESSING);
  });
});

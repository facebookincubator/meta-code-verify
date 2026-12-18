/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

export function isTopWindow(): boolean {
  return window == window.top;
}

// about:blank, about:srcdoc, blob: and data: documents: a page creates them
// rather than loading them, so they have no response of their own.
export function isLocalDocument(location: Location = window.location): boolean {
  return ['about:', 'blob:', 'data:'].includes(location.protocol);
}

export function isSameDomainAsTopWindow(): boolean {
  try {
    // This is inside a try/catch because even attempting to access the `origin`
    // property will throw a SecurityError if the domains don't match.
    return window.location.origin === window.top?.location.origin;
  } catch {
    return false;
  }
}

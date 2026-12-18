/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import {MANIFEST_TIMEOUT, Origin} from '../config';

type ManifestID = {
  origin: Origin;
  version: string;
  // The manifest's type ("main" or "longtail"), as named by the page.
  otherType: string;
};

export type ManifestWaiter = ManifestID & {
  // Tells the frame whether the manifest was validated in time.
  respond: (loaded: boolean) => void;
  // Runs if the manifest isn't validated in time, even if the frame is gone.
  onTimeout: () => void;
};

const VALIDATED_MANIFESTS = new Set<string>();

// Frames that don't load their own manifest, waiting for a manifest their
// elements need to be validated (usually by their top frame), with the timer
// that gives up on it.
const MANIFEST_WAITERS = new Map<
  ManifestWaiter,
  ReturnType<typeof setTimeout>
>();

function getKey({origin, version, otherType}: ManifestID): string {
  return `${origin}_${version}_${otherType}`;
}

function respond(waiter: ManifestWaiter, loaded: boolean): void {
  try {
    waiter.respond(loaded);
  } catch {
    // Answering a frame that's gone may throw. Keep answering the others.
  }
}

export function recordValidatedManifest(manifest: ManifestID): void {
  const key = getKey(manifest);
  VALIDATED_MANIFESTS.add(key);
  MANIFEST_WAITERS.forEach((timeoutID, waiter) => {
    if (getKey(waiter) === key) {
      clearTimeout(timeoutID);
      MANIFEST_WAITERS.delete(waiter);
      respond(waiter, true);
    }
  });
}

export function addManifestWaiter(waiter: ManifestWaiter): void {
  if (VALIDATED_MANIFESTS.has(getKey(waiter))) {
    respond(waiter, true);
    return;
  }
  MANIFEST_WAITERS.set(
    waiter,
    setTimeout(() => {
      MANIFEST_WAITERS.delete(waiter);
      waiter.onTimeout();
      respond(waiter, false);
    }, MANIFEST_TIMEOUT),
  );
}

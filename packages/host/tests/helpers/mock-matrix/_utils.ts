import type Owner from '@ember/owner';
import { settled, waitUntil } from '@ember/test-helpers';

import type { RealmAction } from '@cardstack/runtime-common';
import {
  APP_BOXEL_DASHBOARD_EVENT_TYPE,
  APP_BOXEL_REALM_EVENT_TYPE,
  APP_BOXEL_TOOL_RESULT_EVENT_TYPE,
  APP_BOXEL_TOOL_RESULT_REL_TYPE,
} from '@cardstack/runtime-common/matrix-constants';

import type RealmService from '@cardstack/host/services/realm';

import { setupAuthEndpoints } from '../';

import type { Config } from '../mock-matrix';
import type { MockSDK } from './_sdk';
import type { RealmEvent } from '@cardstack/base/matrix-event';

import type * as MatrixSDK from 'matrix-js-sdk';

type IEvent = MatrixSDK.IEvent;

export class MockUtils {
  constructor(
    private testState: { owner?: Owner; sdk?: MockSDK; opts?: Config },
    readonly start: () => Promise<void>,
  ) {}
  getRoomEvents = (roomId: string) => {
    return this.testState.sdk!.getRoomEvents(roomId);
  };
  // Wait until the mock homeserver holds at least `count` m.room.message
  // events for the room, then return them. Sending a message renders an
  // optimistic bubble at click-time while the pre-send pipeline (context
  // summary, card/file serialization, media uploads) continues past
  // `settled()` — those legs run outside any test waiter; only the mutex
  // dispatches (the sendEvent and room-state legs) are waiter-tracked.
  // DOM-based waits therefore prove nothing about server-side delivery;
  // assertions on `getRoomEvents` must wait on the server state itself.
  waitForRoomMessages = async (roomId: string, count: number) => {
    let messages = () =>
      this.getRoomEvents(roomId).filter((e) => e.type === 'm.room.message');
    try {
      await waitUntil(() => messages().length >= count, { timeout: 10_000 });
    } catch (e) {
      // Dump the room's actual events so a send that failed (its optimistic
      // bubble stays client-side and never reaches the mock homeserver) is
      // distinguishable from a send that is merely slow.
      let events = this.getRoomEvents(roomId);
      throw new Error(
        `timed out waiting for ${count} m.room.message event(s) in ${roomId}; ` +
          `mock homeserver has ${events.length} event(s): ` +
          JSON.stringify(
            events.map((event) => ({
              type: event.type,
              event_id: event.event_id,
            })),
          ),
        { cause: e },
      );
    }
    return messages();
  };
  // Wait until the mock homeserver holds the result event for a tool call,
  // then return it. A tool's run holds a test waiter until its result event
  // is sent, so after a settle this returns at once; the wait remains for
  // callers that do not settle first. The event's `m.relates_to.key` is the
  // call's status, and `failureReason` says why a call that did not apply
  // failed.
  waitForToolResult = async (roomId: string, toolCallId: string) => {
    let findResult = () =>
      this.getRoomEvents(roomId).find(
        (event) =>
          event.type === APP_BOXEL_TOOL_RESULT_EVENT_TYPE &&
          event.content['m.relates_to']?.rel_type ===
            APP_BOXEL_TOOL_RESULT_REL_TYPE &&
          event.content.commandRequestId === toolCallId,
      );
    await waitUntil(() => findResult(), {
      timeout: 10_000,
      timeoutMessage: `no result event for tool call ${toolCallId} in ${roomId}`,
    });
    return findResult()!;
  };
  getRoomIds = () => {
    // A realm can fire a deferred `broadcastRealmEvent` (the trailing `index`
    // event of an indexing run) after the owning test has ended and
    // `setupMockMatrix`'s afterEach has torn the mock SDK down. The test
    // adapter's broadcast path reads room ids through here; without this guard
    // a late broadcast throws `Cannot read properties of undefined (reading
    // 'serverState')` as a QUnit *global failure*, which fails an unrelated
    // sibling test instead of the test that leaked the broadcast. No SDK means
    // there are no rooms to deliver to, so report none.
    if (!this.testState.sdk) {
      return [];
    }
    return this.testState.sdk.serverState.rooms.map((r) => r.id);
  };

  getRoomIdForRealmAndUser = (realmURL: string, userId: string) => {
    return getRoomIdForRealmAndUser(realmURL, userId);
  };

  getRoomState = (roomId: string, eventType: string, stateKey?: string) => {
    return this.testState.sdk!.serverState.getRoomState(
      roomId,
      eventType,
      stateKey,
    );
  };

  getSystemCardAccountData = () => {
    return this.testState.opts?.systemCardAccountData;
  };

  getDashboardState = () => {
    return this.testState.opts?.dashboardState;
  };

  // Replaces the dashboard key on the server without syncing it, as login
  // then reads it.
  setStoredDashboardState = (content: Record<string, unknown>) => {
    this.testState.opts!.dashboardState = content;
  };

  // Makes the server's next reads of the dashboard key fail.
  setDashboardStateReadError = (error: Error) => {
    this.testState.opts!.dashboardStateReadError = error;
  };

  // Makes the server's writes of the dashboard key fail, until cleared.
  setDashboardStateWriteError = (error?: Error) => {
    this.testState.opts!.dashboardStateWriteError = error;
  };

  // Holds the sync echoes of this tab's dashboard writes until
  // releaseDashboardEcho delivers them, so a test can deliver them late or
  // out of order. Opening a card writes the key too, the first time.
  holdDashboardEchoes = () => {
    this.testState.opts!.heldDashboardEchoes = [];
  };

  // Delivers the held echo of the `index`th write made since
  // holdDashboardEchoes, as /sync would.
  releaseDashboardEcho = async (index: number) => {
    let echo = this.testState.opts!.heldDashboardEchoes![index];
    if (!echo) {
      throw new Error(`no held dashboard echo at ${index}`);
    }
    echo();
    await settled();
  };

  // Writes the dashboard key as another tab or device would, and syncs it to
  // this tab.
  setDashboardStateFromAnotherDevice = async (
    content: Record<string, unknown>,
  ) => {
    await this.testState.sdk!.client!.setAccountData(
      APP_BOXEL_DASHBOARD_EVENT_TYPE as any,
      content as any,
    );
  };

  getActiveRealms = () => {
    return this.testState.opts?.activeRealms ?? [];
  };

  getActiveRealmServers = () => {
    return this.testState.opts?.activeRealmServers ?? [];
  };

  getRealmEventMessagesSince = (roomId: string, since: number) => {
    return this.testState
      .sdk!.serverState.getRoomEvents(roomId)
      .filter(
        (e: IEvent) => isRealmEvent(e) && e.origin_server_ts > since,
      ) as RealmEvent[];
  };

  get loggedInAs(): string | undefined {
    return this.testState.opts?.loggedInAs;
  }

  // The permissions a session this homeserver mints for `realmURL` carries,
  // set for that realm alone. Unlike `setRealmPermissions`, every other
  // realm's sessions and the realm-server's `_realm-auth` answers are left as
  // they are.
  setRealmSessionPermissions = (
    realmURL: string,
    permissions: RealmAction[],
  ) => {
    let opts = this.testState.opts!;
    opts.realmPermissions = {
      ...(opts.realmPermissions ?? {}),
      [realmURL]: permissions,
    };
  };

  // Whether the sessions this homeserver mints for `realmURL` carry the
  // `policy` claim, as the realm's own session route does when it names one.
  setRealmNamesPolicy = (realmURL: string, namesPolicy: boolean) => {
    let opts = this.testState.opts!;
    let others = (opts.realmsNamingPolicy ?? []).filter((r) => r !== realmURL);
    opts.realmsNamingPolicy = namesPolicy ? [...others, realmURL] : others;
  };

  setRealmPermissions = (permissions: Record<string, RealmAction[]>) => {
    this.testState.opts!.realmPermissions = permissions;
    (this.testState.owner!.lookup('service:realm') as RealmService).logout();

    setupAuthEndpoints(permissions);
  };
  simulateRemoteMessage = (
    roomId: string,
    sender: string,
    content: MatrixSDK.IEvent['content'],
    overrides?: {
      event_id?: string;
      state_key?: string;
      origin_server_ts?: number;
      type?: string;
    },
  ) => {
    return this.testState.sdk!.serverState.addRoomEvent(
      sender,
      {
        room_id: roomId,
        type: overrides?.type ?? 'm.room.message',
        content,
      },
      overrides,
    );
  };

  simulateToDeviceEvent = (
    type: string,
    content: Record<string, any>,
    sender?: string,
  ) => {
    this.testState.sdk!.client!.simulateToDeviceEvent(type, content, sender);
  };

  setReadReceipt = (roomId: string, eventId: string, reader: string) => {
    return this.testState.sdk!.serverState.addReceiptEvent(
      roomId,
      eventId,
      reader,
      'm.read' as MatrixSDK.ReceiptType,
    );
  };

  setExpiresInSec = (sec: number) => {
    this.testState.opts!.expiresInSec = sec;
  };
  setActiveRealms = (realmURLs: string[]) => {
    this.testState.opts!.activeRealms = realmURLs;
  };
  // The favorites the account starts with, read when the app logs in.
  setWorkspaceFavorites = (realmURLs: string[]) => {
    this.testState.opts!.workspaceFavorites = realmURLs;
  };
  setLoginWithTokenInterceptor = (
    fn:
      | ((token: string, deviceId?: string) => Promise<MatrixSDK.LoginResponse>)
      | undefined,
  ) => {
    this.testState.opts!.loginWithTokenInterceptor = fn;
  };
  createAndJoinRoom = ({
    sender,
    name,
    id,
    timestamp,
    roomType,
  }: {
    sender: string;
    name: string;
    id?: string;
    timestamp?: number;
    // The room's `m.room.create` type, which sliding sync lists filter on.
    roomType?: string;
  }) => {
    let roomId = this.testState.sdk!.serverState.createRoom(
      sender,
      name,
      timestamp,
      id,
      roomType,
    );
    return roomId;
  };
  getUploadedContents = () => {
    return this.testState.sdk!.serverState.getUploadedContents();
  };
  setUploadContentInterceptor = (fn: (() => Promise<void>) | undefined) => {
    this.testState.opts!.uploadContentInterceptor = fn;
  };
  setSendEventInterceptor = (
    fn:
      | ((event: {
          type: string;
          content: Record<string, any>;
        }) => Promise<void>)
      | undefined,
  ) => {
    this.testState.opts!.sendEventInterceptor = fn;
  };

  setRoomState = (
    roomId: string,
    eventType: string,
    content: Record<string, any>,
    stateKey?: string,
  ) => {
    return this.testState.sdk!.serverState.setRoomState(
      this.testState.opts?.loggedInAs || 'unknown_user',
      roomId,
      eventType as string,
      content,
      stateKey,
    );
  };
}

function isRealmEvent(e: IEvent): e is RealmEvent {
  return e.type === APP_BOXEL_REALM_EVENT_TYPE;
}

export function getRoomIdForRealmAndUser(realmURL: string, userId: string) {
  return `test-session-room-realm-${realmURL}-user-${userId}`;
}

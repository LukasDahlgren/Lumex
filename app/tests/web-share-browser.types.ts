// Compiled by npm run typecheck. No application or gateway process is started.
import type {
  BrowserLibrary, BrowserMovie, BrowserMovieInfo, BrowserProfile, BrowserSession,
  BrowserSessionContext, WebShareBrowserApi, WebShareBrowserConfig,
} from "../src/shared/web-share-browser";

type Assert<T extends true> = T;
type Absent<T, Keys extends string> = Extract<Keys, keyof T> extends never ? true : false;

export type BrowserContractChecks = [
  Assert<BrowserSessionContext["role"] extends "viewer" ? true : false>,
  Assert<WebShareBrowserConfig["adminEnabled"] extends false ? true : false>,
  Assert<Absent<BrowserSession, "sessionId" | "credential" | "canUpload" | "imageToken">>,
  Assert<WebShareBrowserConfig["historyEnabled"]>,
  Assert<Absent<BrowserProfile, "password" | "sessionId" | "deviceId" | "progress">>,
  Assert<Absent<BrowserLibrary, "transfers">>,
  Assert<Absent<BrowserMovie, "lastPlayedAt" | "relPath">>,
  Assert<Absent<BrowserMovieInfo, "relPath">>,
  Assert<Absent<WebShareBrowserApi["POST /api/tracks"]["body"], "profileId" | "sessionId">>,
  Assert<Absent<WebShareBrowserApi, "GET /api/transfers" | "POST /api/transfers/url" | "POST /api/transfers/cancel">>,
  Assert<Absent<WebShareBrowserApi["POST /login"]["body"], "role" | "profileId" | "canUpload">>,
  Assert<Absent<WebShareBrowserApi["POST /api/favorite"]["body"], "profileId" | "sessionId">>,
  Assert<Absent<WebShareBrowserApi["POST /api/watchlist"]["body"], "profileId" | "sessionId">>,
];

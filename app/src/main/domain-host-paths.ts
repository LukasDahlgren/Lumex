/** Where the services that host the owner's own domain live on this computer, outside any user's folders. */
import * as path from "node:path";

export const MAC_DOMAIN_ROOT = "/Library/Application Support/Lumex/web-share";

/** A key file the desktop app shares with the login gateway. Null where hosting a domain isn't supported. */
export function domainKeyFile(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === "win32") {
    const programData = env.ProgramData?.trim() || env.PROGRAMDATA?.trim() || "C:\\ProgramData";
    return path.win32.join(programData, "Lumex", "web-share", "shared-auth", name);
  }
  if (platform === "darwin") return path.posix.join(MAC_DOMAIN_ROOT, "shared-auth", name);
  return null;
}

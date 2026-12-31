// A copy of the plugin in a folder of its own, for a test server to load: it builds no plugin whose `node_modules` holds
// Pi Roam itself inside the plugin's folder, so the copy links the folder instead.

import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

export async function pluginCopy(): Promise<{ readonly root: string; remove(): Promise<void> }> {
	const parent = await mkdtemp(join(tmpdir(), "bifrost-plugin-"));
	const root = join(parent, "plugin");
	await cp(ROOT, root, { recursive: true, filter: (from) => !["node_modules", "test"].includes(basename(from)) });
	await symlink(join(ROOT, "node_modules"), join(root, "node_modules"));
	return { root, remove: () => rm(parent, { recursive: true, force: true }) };
}

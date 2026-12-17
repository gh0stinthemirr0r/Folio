// Plug-ins add commands, from a folder an administrator names. They run with the same rights as Folio, so they
// only ever come from that folder, never from a document, an API call or a person using the app.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as core from '@folio/core';
import { registerPluginCommand, LoadedPlugin, PluginCommand, setLoadedPlugins } from '@folio/commands';

export type { LoadedPlugin };

/** Loads each plug-in in a folder. One that fails is reported, and the rest still load. */
export async function loadPlugins(folder: string | undefined): Promise<LoadedPlugin[]> {
  if (!folder) return [];
  const root = resolve(folder);
  if (!existsSync(root)) throw new Error(`The plug-in folder ${root} does not exist`);
  const out: LoadedPlugin[] = [];
  for (const entry of readdirSync(root).sort()) {
    const dir = join(root, entry);
    const manifestPath = join(dir, 'plugin.json');
    if (!statSync(dir).isDirectory() || !existsSync(manifestPath)) continue;
    const loaded: LoadedPlugin = { name: entry, version: '', commands: [] };
    out.push(loaded);
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string; version?: string; description?: string; main?: string };
      if (!manifest.name || !/^[a-z][a-z0-9-]{0,40}$/.test(manifest.name)) throw new Error('plugin.json needs a name of lower-case letters, digits and dashes');
      loaded.name = manifest.name;
      loaded.version = String(manifest.version ?? '');
      loaded.description = manifest.description;
      const main = resolve(dir, manifest.main ?? 'index.mjs');
      if (!main.startsWith(dir + sep)) throw new Error('The plug-in\'s main file has to be inside its folder');
      const module = (await import(pathToFileURL(main).href)) as { default?: unknown };
      if (typeof module.default !== 'function') throw new Error('The main file has to export a function by default');
      await (module.default as (folio: unknown) => unknown)({
        core,
        command(def: PluginCommand): void {
          loaded.commands.push(registerPluginCommand(loaded.name, def));
        },
      });
    } catch (e) {
      loaded.error = (e as Error).message;
    }
  }
  setLoadedPlugins(out);
  return out;
}

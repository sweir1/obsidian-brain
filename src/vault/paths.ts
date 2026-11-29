/**
 * The one place a caller-supplied path is turned into a file location.
 *
 * Every tool that touches a file on disk goes through `resolveVaultPath`, so
 * there is exactly one check standing between an MCP client (which may be
 * steered by text inside a note or a web page) and the rest of the disk.
 *
 * What it rejects: `..` segments, absolute paths outside the vault, Windows
 * drive letters and UNC paths, NUL and other control characters, hidden
 * (dot-prefixed) folders and files such as `.obsidian` and `.git`, and empty
 * paths. What it allows: anything that stays inside the vault folder,
 * including folders the user has symlinked into the vault — Obsidian follows
 * those, so we do too. Containment is checked on the path as written, not on
 * where a symlink points: a symlink the user created inside the vault may
 * lead outside it, and tools will follow it, exactly as Obsidian does. No
 * tool creates symlinks, so only the user can add such a route.
 *
 * When a path names a file or folder to be created (`create_note`, the
 * destination of `move_note`) and the vault is on Windows, names Windows
 * can't hold are refused too: reserved device names (`CON`, `NUL`, `COM1`,
 * … with or without an extension), names ending in a dot or space, and the
 * characters `< > : " | ? *`. They're allowed elsewhere, so an existing note
 * such as `Con.md` on a Mac stays readable and editable.
 */
import path from 'node:path';

export class VaultPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultPathError';
  }
}

export interface VaultPath {
  /** Vault-relative, `/`-separated, normalised (no `.` / `..` / empty segments). */
  rel: string;
  /** Absolute location on disk. */
  abs: string;
}

// C0 control characters (incl. NUL, tab, newline) and DEL.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE = /^[a-zA-Z]:/;
// Windows device names, reserved with any extension and in any case
// (`con.md`, `NUL.txt`); the superscript digits are reserved too.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(\..*)?$/i;
const WINDOWS_FORBIDDEN_CHARS = /[<>:"|?*]/;

export interface VaultPathOptions {
  /**
   * The path names something about to be created, so names the vault's
   * filesystem can't hold are refused up front with a clear message.
   */
  creating?: boolean;
  /** Override platform detection (tests). Defaults to the running OS or a `C:\` vault path. */
  windows?: boolean;
}

function windowsNameProblem(seg: string): string | null {
  if (WINDOWS_RESERVED.test(seg)) return `"${seg}" is a reserved device name on Windows`;
  if (/[. ]$/.test(seg)) return `"${seg}" ends in a dot or space, which Windows drops`;
  if (WINDOWS_FORBIDDEN_CHARS.test(seg)) return `"${seg}" contains a character Windows doesn't allow in file names (< > : " | ? *)`;
  return null;
}

/**
 * Normalise `input` to a vault-relative `/` path, or throw `VaultPathError`
 * if it would point outside the vault. `label` names the argument in error
 * messages (e.g. "destination").
 *
 * Backslashes are treated as separators: Obsidian forbids them in file
 * names, and a Windows-style `Folder\Note.md` should land in `Folder/`.
 * An absolute path is accepted only when it lies inside the vault, and is
 * converted to the relative form.
 */
export function toVaultRelative(
  vaultPath: string,
  input: string,
  label = 'path',
  opts: VaultPathOptions = {},
): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new VaultPathError(`${label} is empty`);
  }
  if (CONTROL_CHARS.test(input)) {
    throw new VaultPathError(`${label} contains a control character`);
  }

  let p = input.replace(/\\/g, '/');

  if (p.startsWith('//')) {
    throw new VaultPathError(`${label} "${input}" is a network path; use a path inside the vault`);
  }
  if (p.startsWith('/') || WINDOWS_DRIVE.test(p)) {
    // Compare against the vault on the same footing (both `/`-separated).
    const api = WINDOWS_DRIVE.test(vaultPath) ? path.win32 : path;
    const vault = api.resolve(vaultPath).replace(/\\/g, '/').replace(/\/+$/, '');
    const sameCase = (s: string) => (WINDOWS_DRIVE.test(vault) ? s.toLowerCase() : s);
    if (sameCase(p) === sameCase(vault) || sameCase(p).startsWith(`${sameCase(vault)}/`)) {
      // An absolute path inside the vault: use the part below the vault.
      p = p.slice(vault.length);
    } else if (WINDOWS_DRIVE.test(p)) {
      throw new VaultPathError(`${label} "${input}" is outside the vault`);
    }
    // Otherwise a leading `/` means the vault root (`/Projects/A.md` is
    // `Projects/A.md`), as it always has; the segment checks below still
    // apply, so it can't climb out.
  }

  const segments: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      throw new VaultPathError(`${label} "${input}" uses "..", which isn't allowed; use a path inside the vault`);
    }
    if (WINDOWS_DRIVE.test(seg)) {
      throw new VaultPathError(`${label} "${input}" contains a drive letter`);
    }
    if (seg.startsWith('.')) {
      // Hidden folders and files (`.obsidian`, `.git`, `.trash`) hold app
      // config, plugins and history — never notes. Obsidian doesn't show
      // them and the index skips them, so no tool needs to write there.
      throw new VaultPathError(`${label} "${input}" is inside a hidden folder or file ("${seg}"), which notes can't use`);
    }
    segments.push(seg);
  }
  if (segments.length === 0) {
    throw new VaultPathError(`${label} "${input}" doesn't name a file or folder inside the vault`);
  }
  const windows = opts.windows ?? (process.platform === 'win32' || WINDOWS_DRIVE.test(vaultPath));
  if (opts.creating && windows) {
    for (const seg of segments) {
      const problem = windowsNameProblem(seg);
      if (problem) throw new VaultPathError(`${label} "${input}": ${problem}`);
    }
  }
  return segments.join('/');
}

/**
 * `toVaultRelative` plus the absolute location, with a final containment
 * check on the joined path as a backstop.
 */
export function resolveVaultPath(
  vaultPath: string,
  input: string,
  label = 'path',
  opts: VaultPathOptions = {},
): VaultPath {
  const rel = toVaultRelative(vaultPath, input, label, opts);
  const root = path.resolve(vaultPath);
  const abs = path.resolve(root, ...rel.split('/'));
  const back = path.relative(root, abs);
  if (back === '' || back.startsWith('..') || path.isAbsolute(back)) {
    throw new VaultPathError(`${label} "${input}" is outside the vault`);
  }
  return { rel, abs };
}

/** Join vault-relative segments, skipping empty ones (`joinVaultRel('', 'a.md')` → `a.md`). */
export function joinVaultRel(...parts: Array<string | undefined>): string {
  return parts.filter((p): p is string => !!p && p !== '.').join('/');
}

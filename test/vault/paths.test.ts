import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { resolveVaultPath, toVaultRelative, joinVaultRel, VaultPathError } from '../../src/vault/paths.js';

const VAULT = path.resolve('/tmp/obsidian-brain-test-vault');

describe('toVaultRelative — every way out of the vault is refused', () => {
  it.each([
    ['parent segment', '../outside.md'],
    ['parent segment deeper', 'Notes/../../outside.md'],
    ['parent segment with backslashes', 'Notes\\..\\..\\outside.md'],
    ['bare ..', '..'],
    ['Windows drive letter', 'C:\\Users\\me\\.ssh\\id_rsa'],
    ['Windows drive letter, forward slashes', 'C:/Windows/System32/x.md'],
    ['drive letter mid-path', 'Notes/C:/x.md'],
    ['UNC path', '\\\\server\\share\\x.md'],
    ['network path with slashes', '//server/share/x.md'],
    ['NUL byte', 'note\u0000.md'],
    ['newline', 'note\n.md'],
    ['DEL', 'note\u007f.md'],
    ['hidden Obsidian config', '.obsidian/plugins/x/main.js'],
    ['hidden Obsidian config in capitals', '.OBSIDIAN/plugins/x/main.js'],
    ['hidden Obsidian config, mixed case', '.Obsidian/plugins/x/main.js'],
    ['hidden git folder', 'Notes/.git/config'],
    ['hidden git folder, mixed case', 'Notes/.Git/config'],
    ['hidden trash folder', '.Trash/x.md'],
    ['empty', ''],
    ['whitespace only', '   '],
    ['only dots and slashes', './/./'],
  ])('%s: %j', (_label, input) => {
    expect(() => toVaultRelative(VAULT, input)).toThrow(VaultPathError);
  });

  it('names the argument in the error', () => {
    expect(() => toVaultRelative(VAULT, '../x.md', 'destination')).toThrow(/^destination "\.\.\/x\.md" uses "\.\."/);
  });

  it('refuses an absolute path outside the vault when it has a drive letter', () => {
    expect(() => toVaultRelative('C:\\Vault', 'D:\\Other\\x.md')).toThrow(/outside the vault/);
  });
});

describe('toVaultRelative — paths inside the vault are normalised', () => {
  it.each([
    ['plain', 'Notes/A.md', 'Notes/A.md'],
    ['backslashes', 'Notes\\Sub\\A.md', 'Notes/Sub/A.md'],
    ['./ and duplicate slashes', './Notes//A.md', 'Notes/A.md'],
    ['trailing slash', 'Notes/Sub/', 'Notes/Sub'],
    ['leading slash means the vault root', '/Projects/A.md', 'Projects/A.md'],
    ['an absolute path that is really outside is pinned to the vault root', '/etc/passwd', 'etc/passwd'],
    ['dots inside a name', 'v1.2/notes..md', 'v1.2/notes..md'],
    ['unicode', 'Café/日本語.md', 'Café/日本語.md'],
  ])('%s', (_label, input, expected) => {
    expect(toVaultRelative(VAULT, input)).toBe(expected);
  });

  it('converts an absolute path inside the vault to a relative one', () => {
    expect(toVaultRelative(VAULT, path.join(VAULT, 'Notes', 'A.md'))).toBe('Notes/A.md');
  });

  it('accepts a Windows absolute path inside a Windows vault, ignoring case', () => {
    expect(toVaultRelative('C:\\Vault', 'c:\\vault\\Notes\\A.md')).toBe('Notes/A.md');
  });
});

describe('resolveVaultPath', () => {
  it('returns the relative and absolute forms', () => {
    const r = resolveVaultPath(VAULT, 'Notes\\A.md');
    expect(r.rel).toBe('Notes/A.md');
    expect(r.abs).toBe(path.join(VAULT, 'Notes', 'A.md'));
  });

  it('keeps folders symlinked into the vault usable (checks the path as written, not the link target)', () => {
    // `Linked` may be a symlink to anywhere; it's inside the vault as written,
    // which is what Obsidian goes by too.
    expect(resolveVaultPath(VAULT, 'Linked/Note.md').abs).toBe(path.join(VAULT, 'Linked', 'Note.md'));
  });

  it('refuses the vault folder itself', () => {
    expect(() => resolveVaultPath(VAULT, '.')).toThrow(VaultPathError);
  });
});

describe('joinVaultRel', () => {
  it('skips empty and "." parts', () => {
    expect(joinVaultRel(undefined, 'a.md')).toBe('a.md');
    expect(joinVaultRel('', 'a.md')).toBe('a.md');
    expect(joinVaultRel('.', 'a.md')).toBe('a.md');
    expect(joinVaultRel('Notes', 'a.md')).toBe('Notes/a.md');
  });
});

describe('names Windows cannot hold', () => {
  const create = (input: string, windows: boolean) =>
    toVaultRelative(VAULT, input, 'path', { creating: true, windows });

  it.each([
    ['CON.md'],
    ['con.md'],
    ['Notes/NUL'],
    ['PRN.txt'],
    ['aux.md'],
    ['Logs/COM1.md'],
    ['lpt9.md'],
    ['COM\u00b9.md'],
    ['Folder./Note.md'],
    ['Folder /Note.md'],
    ['Note.md '],
    ['What? A note.md'],
    ['a|b.md'],
    ['say "hi".md'],
  ])('refuses %j when creating on Windows', (input) => {
    expect(() => create(input, true)).toThrow(VaultPathError);
  });

  it('says what is wrong with the name', () => {
    expect(() => create('CON.md', true)).toThrow(/reserved device name on Windows/);
    expect(() => create('Folder./x.md', true)).toThrow(/ends in a dot or space/);
  });

  it.each([['Console.md'], ['Content/NULL.md'], ['COM10.md'], ['Pros and cons.md'], ['v1.2/x.md']])(
    'allows look-alikes such as %j',
    (input) => {
      expect(create(input, true)).toBe(input);
    },
  );

  it('allows those names on macOS and Linux, and for existing notes everywhere', () => {
    expect(create('Con.md', false)).toBe('Con.md');
    expect(toVaultRelative(VAULT, 'Con.md', 'path', { windows: true })).toBe('Con.md');
  });

  it('treats a C:\\ vault as Windows', () => {
    expect(() => toVaultRelative('C:\\Vault', 'NUL.md', 'path', { creating: true })).toThrow(/reserved/);
  });
});

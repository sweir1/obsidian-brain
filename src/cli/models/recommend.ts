import type { Command } from 'commander';
import {
  EMBEDDING_PRESETS,
} from '../../embeddings/presets.js';
import { autoRecommendPreset } from '../../embeddings/auto-recommend.js';
import { printJson } from './output.js';
import { resolveConfig } from '../../config.js';
import { UserError, formatUserError } from '../../errors.js';

export function registerRecommendCommand(parent: Command): void {
  // -------------------------------------------------------------------------
  // models recommend
  // -------------------------------------------------------------------------
  parent
    .command('recommend')
    .description(
      'Inspect the vault and recommend the best embedding preset. Reads VAULT_PATH from env.',
    )
    .action(async () => {
      // Same resolution as every other command (VAULT_PATH, then the legacy
      // KG_VAULT_PATH alias), and the same error + hint when neither is set.
      let vaultPath: string;
      try {
        vaultPath = resolveConfig({}).vaultPath;
      } catch (err) {
        if (!(err instanceof UserError)) throw err;
        process.stderr.write(formatUserError(err));
        process.exit(1);
      }

      // No stored-model argument: this is an on-demand check whose answer the
      // user puts into EMBEDDING_PRESET, so a model recorded by an earlier
      // boot (every index has one) must not suppress it. An explicit
      // EMBEDDING_PRESET / EMBEDDING_MODEL still skips.
      const result = await autoRecommendPreset(process.env, vaultPath, undefined);

      if (result === null) {
        printJson({
          preset: null,
          reason: 'auto-recommend returned no result',
          skipped: true,
        });
        return;
      }

      if (result.skipped) {
        printJson({
          preset: result.preset,
          reason: result.reason,
          skipped: true,
        });
        return;
      }

      printJson({
        preset: result.preset,
        model: EMBEDDING_PRESETS[result.preset]?.model ?? null,
        reason: result.reason,
        skipped: false,
      });
    });
}

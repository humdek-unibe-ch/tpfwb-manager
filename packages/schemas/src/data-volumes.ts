// SPDX-FileCopyrightText: 2026 Humdek, University of Bern
// SPDX-License-Identifier: MPL-2.0
/**
 * The named Docker volumes that hold ONE instance's persistent data, without
 * the compose-project prefix (the real volume is `tpfwb_<id>_<name>`).
 *
 * One home for the names: compose generation, backup, restore, clone, remove
 * and orphan scans all read these lists, so a new volume is added in a single
 * place and a test (`compose.test.ts`) fails when compose and this list drift.
 *
 * Three words describe the same data; they are not interchangeable:
 *  - backup AREA `uploads`          = the volumes `form_files` + `assets`
 *  - backup AREA `plugin_artifacts` = the volumes `plugin_artifacts` + `plugin_artifacts_public`
 *  - clone flags `copyUploads` / `copyPluginArtifacts` copy those two areas.
 * A backup stores every volume as `<volume>.tgz` inside its directory.
 */

/** MySQL data directory (dumped with `mysqldump`, never archived as a volume). */
export const DATABASE_VOLUME = 'mysql_data';

/** Form uploads (`var/form-files`) and admin assets (`var/assets`): the `uploads` backup area. */
export const UPLOAD_VOLUMES = ['form_files', 'assets'] as const;

/** Installed plugin packages and their web-served bundles: the `plugin_artifacts` backup area. */
export const PLUGIN_ARTIFACT_VOLUMES = ['plugin_artifacts', 'plugin_artifacts_public'] as const;

/** Every persistent data volume of an instance, in a stable order. */
export const DATA_VOLUMES = [DATABASE_VOLUME, ...PLUGIN_ARTIFACT_VOLUMES, ...UPLOAD_VOLUMES] as const;

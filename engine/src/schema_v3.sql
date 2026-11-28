-- Schema version 3 (korekce po vydání č. 1): diagnostic rebuild next to rerun.
-- A rebuild takes the snapshot of an existing build (build_messages, the original messages) and runs today's preprocessing,
-- prompt and profile over it: a new frozen input in artifacts/reruns/<id>/, one editor call (kind 'rerun'), validation and
-- assembly. Like a rerun it never touches builds, build_messages, messages (the delta) or published editions.
--   mode          'rerun' = frozen request of the build again (optionally with an override); 'rebuild' = new input
--   input_sha256  input.json of the rebuild (a rerun reuses the build's input)
--   config_sha256 editor request configuration of the rebuild
--   timings_json  wait for preprocessing, freeze metrics (fallbacks), phase times

ALTER TABLE reruns ADD COLUMN mode TEXT NOT NULL DEFAULT 'rerun' CHECK (mode IN ('rerun','rebuild'));
ALTER TABLE reruns ADD COLUMN input_sha256 TEXT;
ALTER TABLE reruns ADD COLUMN config_sha256 TEXT;
ALTER TABLE reruns ADD COLUMN timings_json TEXT;

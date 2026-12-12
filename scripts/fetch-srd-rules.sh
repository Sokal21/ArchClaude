#!/usr/bin/env bash
# Vendors the SRD 5.1 (D&D 5e 2014) rules data used by character creation,
# from the MIT-licensed 5e-bits/5e-database repository, pinned to one commit.
# Usage: scripts/fetch-srd-rules.sh [commit-sha]
set -euo pipefail
SHA="${1:-a6212beb4b278917c2cff41c2b04c4ef4f3e0d6f}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/packages/rules/data/srd-2014"
mkdir -p "$DEST"
for f in Ability-Scores Alignments Backgrounds Classes Equipment-Categories Equipment Feats Features Languages Levels Magic-Schools Proficiencies Races Skills Spells Subclasses Subraces Traits Weapon-Properties; do
  curl -fsSL "https://raw.githubusercontent.com/5e-bits/5e-database/$SHA/src/2014/en/5e-SRD-$f.json" -o "$DEST/$f.json"
  echo "  $f.json"
done
echo "$SHA" > "$DEST/SOURCE_COMMIT"

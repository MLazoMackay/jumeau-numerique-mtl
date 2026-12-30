#!/usr/bin/env bash
# Publie public/data sur la branche « donnees », en un seul commit sans historique : le dépôt ne grossit pas
# à chaque recalcul. Le déploiement la récupère. Usage : bash scripts/publier-donnees.sh [--essai]
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
gros=$(find public/data -type f -size +50M)
[ -z "$gros" ] || { echo "Fichiers de plus de 50 Mo :"; echo "$gros"; exit 1; }
octets=$(find public/data -type f -printf '%s\n' | awk '{s+=$1} END {print s}')
echo "$(find public/data -type f | wc -l) fichiers, $((octets / 1000000)) Mo"
[ "$octets" -lt 700000000 ] || { echo "Plus de 700 Mo : GitHub Pages est limité à 1 Go."; exit 1; }
index=$(mktemp -u)
trap 'rm -f "$index"' EXIT
export GIT_INDEX_FILE="$index"
git --work-tree=public/data add -A -f .
arbre=$(git write-tree)
commit=$(printf '%s\n' "${MESSAGE:-Données publiées}" | git commit-tree "$arbre")
echo "commit $commit"
[ "${1:-}" = "--essai" ] || git push --force --no-follow-tags origin "$commit:refs/heads/donnees"

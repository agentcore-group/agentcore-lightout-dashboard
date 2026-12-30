#!/usr/bin/env bash
# 云效 Flow 的 Shell 步骤也可调用。默认只在本机预演。
set -euo pipefail
cd "$(dirname "$0")/.."
tag=${1:-lightout-v0.1.0}
target=${2:---preview}
[[ "$tag" =~ ^lightout-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "版本应为 lightout-vX.Y.Z" >&2; exit 2; }
export COMMIT_SHA="${COMMIT_SHA:-${CI_COMMIT_SHA:-unknown}}"
python3 -B -m unittest discover -s deploy -p 'test_*.py'
node scripts/hash-assets.mjs --check
out="outputs/$tag"
if [[ "$target" == --preview ]]; then
  image="lightout-preview:$tag"
  bash deploy.sh image --image "$image"
  python3 -B deploy/preview.py "$image" "$tag" "$out"
else
  [[ "$target" == --publish && $# == 3 && "$3" =~ ^[a-z0-9][a-z0-9.-]+\.[a-z0-9.-]+/[a-z0-9._/-]+$ ]] || {
    echo "用法 bash deploy/release.sh lightout-vX.Y.Z --publish registry.example.com/team/lightout" >&2; exit 2;
  }
  repo=$3
  image="$repo:$tag"
  bash deploy.sh image --image "$image"
  docker push "$image"
  docker pull --platform linux/amd64 "$image"
  pinned=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image" | awk -F@ -v repo="$repo" '$1==repo {print;exit}')
  python3 -B deploy/make_installer.py --tag "$tag" --image "$pinned" --output "$out"
fi
python3 -I "$out/lightout.pyz" --version
for cluster in ack acs; do
  for db in internal external; do
    python3 -I "$out/lightout.pyz" "$cluster" render --db "$db" >/dev/null
  done
done

#!/usr/bin/env bash
# Mirror some of Footing's test repositories from GitHub into an Azure DevOps project.
#
#   ./scripts/test-repos/mirror-to-ado.sh <ado-organization> [project]
#
# Needs: az (signed in: `az login`), gh (signed in, can read the private test repos), git, curl, jq.
# Auth to Azure DevOps is an Entra token from az, not a PAT. Safe to run again: existing items are kept,
# and the push mirrors GitHub's refs again.
set -euo pipefail

ORG="${1:?usage: mirror-to-ado.sh <ado-organization> [project]}"
PROJECT="${2:-footing-test}"
GH_OWNER="${GH_OWNER:-nquandt}"
REPOS=(${REPOS:-footing-test-python-cli footing-test-dotnet-api footing-test-svelte})

ADO_RESOURCE=499b84ac-1321-427f-aa17-267ca6975798
BASIC_PROCESS=b8a3a935-7e91-48b8-a94c-606d37c3e9f2
BASE="https://dev.azure.com/$ORG"
TOKEN=$(az account get-access-token --resource "$ADO_RESOURCE" --query accessToken -o tsv)
api() { curl -fsS -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" "$@"; }

if ! api "$BASE/_apis/projects/$PROJECT?api-version=7.1" >/dev/null 2>&1; then
  echo "Creating project $PROJECT (Basic process, Git)"
  api -X POST "$BASE/_apis/projects?api-version=7.1" -d "{\"name\":\"$PROJECT\",\"description\":\"Test repositories for Footing\",\"capabilities\":{\"versioncontrol\":{\"sourceControlType\":\"Git\"},\"processTemplate\":{\"templateTypeId\":\"$BASIC_PROCESS\"}}}" >/dev/null
fi
# A GET of the project succeeds before the project is ready: wait for the state wellFormed.
STATE=""
for _ in $(seq 1 60); do
  STATE=$(api "$BASE/_apis/projects/$PROJECT?api-version=7.1" 2>/dev/null | jq -r '.state // empty' || true)
  [ "$STATE" = "wellFormed" ] && break
  sleep 3
done
[ "$STATE" = "wellFormed" ] || { echo "Project $PROJECT is not ready (state: ${STATE:-unknown})" >&2; exit 1; }
PROJECT_ID=$(api "$BASE/_apis/projects/$PROJECT?api-version=7.1" | jq -r .id)

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
for repo in "${REPOS[@]}"; do
  created=""
  for _ in $(seq 1 10); do
    if api "$BASE/$PROJECT/_apis/git/repositories/$repo?api-version=7.1" >/dev/null 2>&1; then created=yes; break; fi
    echo "Creating repository $repo"
    if api -X POST "$BASE/$PROJECT/_apis/git/repositories?api-version=7.1" -d "{\"name\":\"$repo\",\"project\":{\"id\":\"$PROJECT_ID\"}}" >/dev/null 2>&1; then created=yes; break; fi
    sleep 5
  done
  [ -n "$created" ] || { echo "Could not create repository $repo" >&2; exit 1; }
  echo "Mirroring $GH_OWNER/$repo"
  gh repo clone "$GH_OWNER/$repo" "$WORK/$repo" -- --bare --quiet
  git -C "$WORK/$repo" -c http.extraheader="AUTHORIZATION: bearer $TOKEN" push --quiet --mirror "$BASE/$PROJECT/_git/$repo"
done

echo "Done: $BASE/$PROJECT/_git"

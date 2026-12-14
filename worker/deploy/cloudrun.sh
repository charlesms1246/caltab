#!/usr/bin/env bash
# Deploys the hosted worker for Caltab Spot to Cloud Run and ticks it every minute from Cloud Scheduler.
#
#   worker/deploy/cloudrun.sh <service account>          deploy (asks nothing, so read the plan first)
#   DRY_RUN=1 worker/deploy/cloudrun.sh <service account>  read-only checks, then prints every command it would run
#
# <service account> is the identity the worker runs as, the one people share their sheet and calendar with:
# a short name (caltab-spot-worker) or its full address in this project. The same account signs the
# scheduler's calls, so it is also given permission to invoke only this service.
#
# This is the hosted worker only: it serves the connections its own relay lists, each proven with a code the
# relay gave. It never takes CALTAB_SHEET_ID, CALTAB_CALENDAR_ID, RELAY_TOKEN or any Notion variable of the
# single-owner worker, so it cannot be pointed at one person's document by its settings.
set -euo pipefail

SA_IN="${1:-}"
[ -n "$SA_IN" ] || { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 64; }

PROJECT="${PROJECT:-ether8-testnet}"
REGION="${REGION:-asia-south1}"
SERVICE="${SERVICE:-caltab-spot-worker}"
JOB="${JOB:-caltab-spot-worker-tick}"
REPOSITORY="${REPOSITORY:-caltab}"
IMAGE_NAME="${IMAGE_NAME:-spot-worker}"
RELAY_SERVICE="${RELAY_SERVICE:-caltab-spot-relay}"
RELAY_URL="${RELAY_URL:-https://caltab-spot-relay-399136014732.asia-south1.run.app}"
# the secret holding the token the relay calls its worker token: the relay and the worker read the same one
TOKEN_SECRET="${TOKEN_SECRET:-caltab-spot-worker-service-token}"
# only for Notion connections: a private key whose public half the site seals tokens with. Empty: no Notion.
BOX_SECRET="${BOX_SECRET:-}"
DRY_RUN="${DRY_RUN:-0}"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
worker="$(cd "$here/.." && pwd)"
SA="$SA_IN"
case "$SA" in *@*) ;; *) SA="$SA@$PROJECT.iam.gserviceaccount.com" ;; esac

blocked=()
block() { blocked+=("$1"); echo "BLOCKED: $1" >&2; }
# every call names the project: this machine's default project is not this one
g() { gcloud "$@" --project "$PROJECT" 2>/dev/null; }
run() {
  printf '+'; printf ' %q' "$@"; printf '\n'
  [ "$DRY_RUN" = 1 ] || "$@"
}

# ---- what must never be touched: Caltab's own services, scheduler jobs and secrets
PROTECTED_SERVICES="caltab-worker caltab-fleet caltab-notion caltab-relay caltab-keeper caltab-mcp caltab-spot-relay"
PROTECTED_JOBS="caltab-worker-tick caltab-fleet-tick caltab-notion-tick caltab-pricer-tick"
PROTECTED_SECRETS="caltab-relay-token caltab-worker-service-token caltab-notion-box-private caltab-notion-token caltab-link-secret caltab-proxy-secret caltab-relay-agent-token caltab-mcp-secret caltab-mcp-service-token caltab-keeper-key caltab-keeper-token caltab-venue-key"
in_list() { case " $2 " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
in_list "$SERVICE" "$PROTECTED_SERVICES" && block "SERVICE=$SERVICE is one of Caltab's own services"
in_list "$JOB" "$PROTECTED_JOBS" && block "JOB=$JOB is one of Caltab's own scheduler jobs"
in_list "$TOKEN_SECRET" "$PROTECTED_SECRETS" && block "TOKEN_SECRET=$TOKEN_SECRET is a secret of Caltab's own relay or worker: make a separate one"
[ -z "$BOX_SECRET" ] || ! in_list "$BOX_SECRET" "$PROTECTED_SECRETS" || block "BOX_SECRET=$BOX_SECRET is Caltab's own Notion key: make a separate one"
case "$SA" in *"@$PROJECT.iam.gserviceaccount.com") ;; *) block "the service account must belong to $PROJECT" ;; esac

# the worker's whole environment, here and nowhere else. Nothing of the single-owner worker is in it.
ENV_VARS="RELAY_URL=$RELAY_URL"
SECRETS="WORKER_SERVICE_TOKEN=$TOKEN_SECRET:latest"
[ -z "$BOX_SECRET" ] || SECRETS="$SECRETS,NOTION_BOX_PRIVATE_KEY=$BOX_SECRET:latest"
for forbidden in CALTAB_SHEET_ID CALTAB_CALENDAR_ID CALTAB_OWNER_EMAIL CALTAB_SERVICE_ACCOUNT RELAY_TOKEN NOTION_PAGE_ID NOTION_TOKEN NOTION_DATA_SOURCE_ID NOTION_OWNER_ID; do
  case ",$ENV_VARS,$SECRETS," in *",$forbidden="*) block "$forbidden would make the worker serve one document, not its relay's connections" ;; esac
done

# ---- read-only checks of what is already there
echo "project $PROJECT, region $REGION, service $SERVICE, runs as $SA" >&2
g iam service-accounts describe "$SA" >/dev/null || block "the service account $SA does not exist (create it, then share the demo sheet and calendar with it)"
g secrets describe "$TOKEN_SECRET" >/dev/null || block "the secret $TOKEN_SECRET does not exist: openssl rand -base64 48 | tr -d '\\n' | gcloud secrets create $TOKEN_SECRET --project $PROJECT --replication-policy automatic --data-file=-"
[ -z "$BOX_SECRET" ] || g secrets describe "$BOX_SECRET" >/dev/null || block "the secret $BOX_SECRET does not exist"

relay_json="$(g run services describe "$RELAY_SERVICE" --region "$REGION" --format=json || true)"
if [ -z "$relay_json" ]; then
  block "cannot read the relay service $RELAY_SERVICE"
else
  # the relay must hold the same token, from the same secret, or every call of the worker is refused
  seen="$(printf '%s' "$relay_json" | python3 -c '
import json, sys
c = json.load(sys.stdin)["spec"]["template"]["spec"]["containers"][0]
for e in c.get("env", []):
    if e["name"] == "WORKER_SERVICE_TOKEN":
        print(e.get("valueFrom", {}).get("secretKeyRef", {}).get("name", "(a plain value)"))
')"
  [ "$seen" = "$TOKEN_SECRET" ] || block "the relay $RELAY_SERVICE has no WORKER_SERVICE_TOKEN from $TOKEN_SECRET (it has: ${seen:-nothing}). Add it, then redeploy the relay: gcloud run services update $RELAY_SERVICE --project $PROJECT --region $REGION --update-secrets WORKER_SERVICE_TOKEN=$TOKEN_SECRET:latest"
  # RELAY_URL must be this relay's own address, so a typo cannot point the worker at Caltab's relay
  urls="$(printf '%s' "$relay_json" | python3 -c '
import json, sys
j = json.load(sys.stdin)
print(j["metadata"].get("annotations", {}).get("run.googleapis.com/urls", ""), j.get("status", {}).get("url", ""))
')"
  case "$urls" in *"$RELAY_URL"*) ;; *) block "RELAY_URL=$RELAY_URL is not an address of $RELAY_SERVICE" ;; esac
fi

# an existing service of this name must already run as this account: it is never switched quietly
existing="$(g run services describe "$SERVICE" --region "$REGION" --format='value(spec.template.spec.serviceAccountName)' || true)"
[ -z "$existing" ] || [ "$existing" = "$SA" ] || block "$SERVICE already runs as $existing, not $SA"
g artifacts repositories describe "$REPOSITORY" --location "$REGION" >/dev/null || block "no Artifact Registry repository $REPOSITORY in $REGION"

if [ "${#blocked[@]}" -gt 0 ] && [ "$DRY_RUN" != 1 ]; then
  echo "nothing was changed: ${#blocked[@]} thing(s) to fix first" >&2
  exit 1
fi

# ---- build: the context is only what the Dockerfile copies, so no local files go up by accident
revision="$(git -C "$worker" rev-parse --short HEAD 2>/dev/null || echo manual)"
[ -z "$(git -C "$worker" status --porcelain -- . 2>/dev/null)" ] || revision="$revision-dirty"
IMAGE="$REGION-docker.pkg.dev/$PROJECT/$REPOSITORY/$IMAGE_NAME:$revision"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -r "$worker/Dockerfile" "$worker/package.json" "$worker/src" "$worker/template" "$stage/"
echo "image $IMAGE" >&2
run gcloud builds submit "$stage" --project "$PROJECT" --tag "$IMAGE"

# ---- the account reads its own secrets, and may invoke only this service
run gcloud secrets add-iam-policy-binding "$TOKEN_SECRET" --project "$PROJECT" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor
[ -z "$BOX_SECRET" ] || run gcloud secrets add-iam-policy-binding "$BOX_SECRET" --project "$PROJECT" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor

# ---- deploy: one instance (ticks must not overlap), no public access, and only the scheduler can reach it
run gcloud run deploy "$SERVICE" --project "$PROJECT" --region "$REGION" --image "$IMAGE" \
  --service-account "$SA" --no-allow-unauthenticated --ingress internal \
  --cpu 0.5 --memory 512Mi --cpu-boost --max-instances 1 --min-instances 0 --concurrency 1 --timeout 300 \
  --set-env-vars "$ENV_VARS" --set-secrets "$SECRETS"
run gcloud run services add-iam-policy-binding "$SERVICE" --project "$PROJECT" --region "$REGION" --member "serviceAccount:$SA" --role roles/run.invoker

# ---- the tick: every minute, signed as the same account. The address is the one Caltab's own jobs use.
number="$(g projects describe "$PROJECT" --format='value(projectNumber)' || echo PROJECT_NUMBER)"
URL="https://$SERVICE-$number.$REGION.run.app"
if g scheduler jobs describe "$JOB" --location "$REGION" >/dev/null; then verb=update; else verb=create; fi
run gcloud scheduler jobs "$verb" http "$JOB" --project "$PROJECT" --location "$REGION" \
  --schedule "* * * * *" --time-zone Etc/UTC --uri "$URL/tick" --http-method POST \
  --oidc-service-account-email "$SA" --oidc-token-audience "$URL" --attempt-deadline 300s

if [ "${#blocked[@]}" -gt 0 ]; then
  echo "DRY RUN: ${#blocked[@]} thing(s) would stop a real run (listed above as BLOCKED)" >&2
  exit 2
fi
echo "done: $SERVICE runs as $SA and ticks every minute. Nothing of Caltab's own services, jobs or secrets was changed." >&2

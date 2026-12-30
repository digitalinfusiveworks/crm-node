#!/usr/bin/env bash
# Runs ON the production server (as root), sent by GitHub Actions through
# AWS Systems Manager. Usage: IMAGE_TAG=<tag> bash server-deploy.sh
#  1. writes /opt/cubigent/api.env from Parameter Store (/crm/prod/env)
#  2. pulls cubigent-api:<tag> from ECR
#  3. replaces the running container
#  4. waits for /health; if it never turns healthy, starts the previous image again
set -euo pipefail
export PATH="$PATH:/snap/bin:/usr/local/bin"   # aws CLI is a snap; SSM shells use a short PATH
export HOME="${HOME:-/root}"                    # SSM runs without HOME; snap apps (aws) need it

: "${IMAGE_TAG:?IMAGE_TAG is required}"
REGION=ap-south-1
REGISTRY=613426353378.dkr.ecr.ap-south-1.amazonaws.com
IMAGE="$REGISTRY/cubigent-api"
NAME=cubigent-api
ENV_DIR=/opt/cubigent
ENV_FILE="$ENV_DIR/api.env"
HEALTH_URL=http://127.0.0.1:8000/health
HEALTH_WAIT_SECONDS=180   # first boot runs index builds and migrations

log() { echo "[deploy $(date -u +%H:%M:%S)] $*"; }

run_container() {
  docker run -d --name "$NAME" \
    --restart always \
    --memory 700m --memory-swap 1500m \
    --env-file "$ENV_FILE" \
    -p 127.0.0.1:8000:8000 \
    --log-opt max-size=10m --log-opt max-file=3 \
    "$1" >/dev/null
}

wait_healthy() {
  local waited=0
  until curl -fsS --max-time 5 "$HEALTH_URL" >/dev/null 2>&1; do
    if ! docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
      log "container stopped while starting"; return 1
    fi
    if [ "$waited" -ge "$HEALTH_WAIT_SECONDS" ]; then return 1; fi
    sleep 5; waited=$((waited + 5))
  done
}

log "settings: reading /crm/prod/env from Parameter Store"
install -d -m 700 "$ENV_DIR"
umask 077
aws ssm get-parameter --region "$REGION" --name /crm/prod/env --with-decryption \
  --query Parameter.Value --output text > "$ENV_FILE.new"
sed -i 's/\r$//' "$ENV_FILE.new"                 # tolerate Windows line endings
# Check BEFORE touching the running container: a bad read must never take the site down.
for key in MONGO_URI JWT_SECRET NODE_ENV; do
  if ! grep -q "^${key}=." "$ENV_FILE.new"; then
    log "ERROR: $key missing from /crm/prod/env ($(wc -c < "$ENV_FILE.new") bytes read). Nothing was changed."
    rm -f "$ENV_FILE.new"; exit 1
  fi
done
log "settings: $(grep -c '^[A-Za-z_][A-Za-z0-9_]*=' "$ENV_FILE.new") values"
mv "$ENV_FILE.new" "$ENV_FILE"

log "image: pulling $IMAGE:$IMAGE_TAG"
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null 2>&1
docker pull -q "$IMAGE:$IMAGE_TAG"

PREVIOUS="$(docker inspect --format '{{.Config.Image}}' "$NAME" 2>/dev/null || true)"
log "previous image: ${PREVIOUS:-none}"

docker rm -f "$NAME" >/dev/null 2>&1 || true
log "starting $IMAGE:$IMAGE_TAG"
run_container "$IMAGE:$IMAGE_TAG"

if wait_healthy; then
  log "healthy: $IMAGE:$IMAGE_TAG is live"
  # keep the current and previous images, remove older unused ones
  docker image prune -af --filter "until=72h" >/dev/null 2>&1 || true
  exit 0
fi

log "NOT healthy after ${HEALTH_WAIT_SECONDS}s. Last log lines:"
docker logs --tail 40 "$NAME" 2>&1 || true
docker rm -f "$NAME" >/dev/null 2>&1 || true
if [ -n "$PREVIOUS" ]; then
  log "rolling back to $PREVIOUS"
  run_container "$PREVIOUS"
  if wait_healthy; then log "rollback healthy"; else log "rollback ALSO unhealthy - check the server"; fi
fi
exit 1

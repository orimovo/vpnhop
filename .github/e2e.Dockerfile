# The e2e suite's own environment in CI: Node, curl and the docker CLI.
# It runs on the host network so the loopback ports vpnhop publishes are on
# its own localhost, as on a laptop. A runner-warden runner is a container,
# whose localhost is not the host's.
FROM docker:29-cli AS cli

FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker

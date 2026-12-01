FROM node:22-bookworm-slim AS node
WORKDIR /deps
COPY express/package.json express/package-lock.json ./
RUN npm ci --ignore-scripts

FROM python:3.13-slim
WORKDIR /repo
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /deps/node_modules express/node_modules
COPY python/requirements.txt contracts/requirements-test.txt /tmp/requirements/
RUN python -m pip install --no-cache-dir -r /tmp/requirements/requirements.txt -r /tmp/requirements/requirements-test.txt
COPY python/backend python/backend
COPY python/ai_gateway python/ai_gateway
COPY python/tests python/tests
COPY contracts contracts
COPY express/package.json express/package.json
COPY express/src express/src
COPY express/scripts/smoke-t4.mjs express/scripts/smoke-t4.mjs
COPY frontend/package.json frontend/package.json
COPY frontend/src frontend/src
COPY factory factory
COPY .codex/agents .codex/agents
COPY .codex/skills/factory .codex/skills/factory
COPY .agents/skills/factory .agents/skills/factory
COPY scripts/test-suites.sh /usr/local/bin/run-leadqual-tests
CMD ["sh", "/usr/local/bin/run-leadqual-tests"]

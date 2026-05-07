# claude-max-proxy / Dockerfile
#
# - Node 22 alpine for a small image
# - Installs Claude Code CLI globally so the Agent SDK can spawn it
# - HOME=/home/node so OAuth credentials at ~/.claude/ live in a mountable
#   volume (so `claude login` only has to run once)
# - Runs as the unprivileged `node` user

FROM node:22-alpine

# git is needed at runtime by the Claude Agent SDK; ca-certificates for HTTPS
RUN apk add --no-cache git ca-certificates

# Install the Claude Code CLI globally — the Agent SDK shells out to it
RUN npm install -g @anthropic-ai/claude-code

WORKDIR /app

# Install proxy deps
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY server.js ./

USER node
ENV HOME=/home/node

EXPOSE 3000
CMD ["node", "server.js"]

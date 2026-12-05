FROM node:24-bookworm
RUN npm install --global @anthropic-ai/claude-code
WORKDIR /opt/whatfrees-eval
COPY . .
USER node
CMD ["node", "eval/fixture.mjs"]

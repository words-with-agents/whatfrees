FROM node:24-bookworm
RUN npm install --global @anthropic-ai/claude-code
WORKDIR /opt/whatfrees-eval
COPY . .
RUN ln -s /opt/whatfrees-eval/dist/cli.mjs /usr/local/bin/whatfrees
USER node
CMD ["node", "eval/fixture.mjs"]

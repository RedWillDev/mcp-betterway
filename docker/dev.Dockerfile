FROM node:24-bookworm

# Development environment only. This is not the Code Mode runtime.
RUN npm install --global @openai/codex@0.178.0 \
    && mkdir -p /workspace/node_modules /home/node/.codex \
    && chown -R node:node /workspace /home/node/.codex

USER node
WORKDIR /workspace
CMD ["bash"]

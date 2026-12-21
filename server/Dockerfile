FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
COPY src ./src

# No npm dependencies in stage 1 (Node built-in http + node:crypto only).
USER node

EXPOSE 10000
CMD ["node", "src/index.js"]

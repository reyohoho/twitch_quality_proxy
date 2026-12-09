FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && mkdir -p /data/spool && chown -R node:node /data
COPY *.js schema.sql ./
USER node
EXPOSE 8787
CMD ["node", "server.js"]

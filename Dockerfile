FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY public ./public
ENV PORT=8788 DATA_DIR=/app/data
RUN mkdir -p /app/data
VOLUME /app/data
EXPOSE 8788
CMD ["node", "src/server.js"]
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8788/api/health || exit 1

FROM mcr.microsoft.com/playwright:v1.66.0-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./server.js
ENV NODE_ENV=production
CMD ["node", "server.js"]

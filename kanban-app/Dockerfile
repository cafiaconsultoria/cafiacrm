FROM node:22-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.js db.js ./
COPY routes ./routes
COPY public ./public

EXPOSE 3000

CMD ["npm", "start"]

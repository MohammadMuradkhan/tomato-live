FROM node:22-slim
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV DB_PATH=/app/data/tomato.db
RUN mkdir data && chown node data
USER node
EXPOSE 3000
CMD ["node","src/server.js"]

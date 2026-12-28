# 在仓库根目录构建:三个目录按相对路径互相读取
ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV npm_config_registry=${NPM_REGISTRY} npm_config_update_notifier=false
WORKDIR /sto
COPY devnet/package.json devnet/package-lock.json devnet/.npmrc devnet/
COPY apps/sto-app/package.json apps/sto-app/package-lock.json apps/sto-app/
RUN npm ci --prefix devnet && npm ci --prefix apps/sto-app
COPY contracts/v1 contracts/v1
COPY devnet/lib devnet/lib
COPY devnet/scripts/deploy.mjs devnet/scripts/
COPY devnet/contracts devnet/contracts
COPY apps/sto-app apps/sto-app
COPY deploy/production/scripts/init.mjs deploy/production/scripts/
# 构建时就编译好合约和网页,运行时不再写入代码目录
RUN npm run build --prefix apps/sto-app && node -e "import('/sto/devnet/lib/compile.mjs').then((m) => m.compile())"
WORKDIR /sto/apps/sto-app
CMD ["node", "server/main.ts"]

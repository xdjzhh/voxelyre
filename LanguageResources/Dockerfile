# ---------- Frontend build ----------
FROM node:20-bookworm-slim AS frontend-build

WORKDIR /workspace/front

COPY LanguageResourcesFront/package.json LanguageResourcesFront/package-lock.json ./
RUN npm ci

COPY LanguageResourcesFront/ ./
RUN npm run build


# ---------- Backend build ----------
FROM maven:3.8.4-openjdk-8 AS backend-build

WORKDIR /workspace/backend

COPY LanguageResourcesBackend/pom.xml ./
COPY LanguageResourcesBackend/src ./src

# Put the Vite production files into Spring Boot's static resource directory.
COPY --from=frontend-build /workspace/front/dist/ ./src/main/resources/static/

# Keep the Maven local repository in a BuildKit cache so dependencies are
# downloaded once; without it every source change re-downloads everything.
RUN --mount=type=cache,target=/root/.m2 \
    mvn -B -DskipTests package


# ---------- Runtime ----------
FROM eclipse-temurin:8-jre

WORKDIR /app

COPY --from=backend-build \
     /workspace/backend/target/LanguageResourcesBackend-0.0.1-SNAPSHOT.jar \
     /app/app.jar

EXPOSE 8080

ENTRYPOINT ["java", "-jar", "/app/app.jar"]

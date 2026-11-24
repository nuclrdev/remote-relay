# syntax=docker/dockerfile:1

# ============================================================================
#  Nuclr relay - production image
#  Multi-stage: build the Spring Boot jar with Maven, then ship a slim,
#  non-root JRE. Nothing host-specific is baked in; compose.yaml
#  publishes the port and sets the JVM options.
# ============================================================================

# ---------- Stage 1: build ----------
# The jar is the same on every platform, so it is built natively even for arm64 images.
FROM --platform=$BUILDPLATFORM maven:3.9-eclipse-temurin-25 AS build
WORKDIR /workspace

# Dependencies first, so this layer is cached until pom.xml changes.
COPY pom.xml ./
RUN mvn -B -q dependency:go-offline

# Tests run in CI before the image is built, so they are skipped here.
COPY src src
RUN mvn -B -q clean package -DskipTests \
 && cp target/dev.nuclr.web.relay-*.jar app.jar

# ---------- Stage 2: runtime ----------
FROM eclipse-temurin:25-jre AS runtime

# curl is what the health check runs against the Actuator endpoint.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 1001 relay \
 && useradd --uid 1001 --gid relay --home-dir /app --shell /usr/sbin/nologin relay

WORKDIR /app
COPY --from=build --chown=relay:relay /workspace/app.jar /app/app.jar

USER relay

EXPOSE 8080

# Half of a 4 GB host; set JAVA_OPTS to change it (512m is plenty for a few people).
ENV JAVA_OPTS="-Xmx2g -XX:+UseZGC"

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=5 \
  CMD curl -fsS http://127.0.0.1:8080/actuator/health || exit 1

# exec keeps the JVM as PID 1, so docker stop shuts it down cleanly.
ENTRYPOINT ["sh", "-c", "exec java $JAVA_OPTS -jar /app/app.jar"]

#!/usr/bin/env bash
set -euo pipefail
# Dedicated disposable KRaft node. Never use the developer's Kafka cluster.
broker=$(docker run --rm -d -p 127.0.0.1:19095:19095 \
  -e KAFKA_NODE_ID=1 -e KAFKA_PROCESS_ROLES=broker,controller \
  -e KAFKA_CONTROLLER_QUORUM_VOTERS=1@localhost:9093 \
  -e KAFKA_CONTROLLER_LISTENER_NAMES=CONTROLLER \
  -e KAFKA_LISTENERS=HOST://:19095,CONTROLLER://:9093 \
  -e KAFKA_ADVERTISED_LISTENERS=HOST://127.0.0.1:19095 \
  -e KAFKA_LISTENER_SECURITY_PROTOCOL_MAP=HOST:PLAINTEXT,CONTROLLER:PLAINTEXT \
  -e KAFKA_INTER_BROKER_LISTENER_NAME=HOST \
  -e KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR=1 \
  -e KAFKA_TRANSACTION_STATE_LOG_MIN_ISR=1 \
  -e KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR=1 \
  -e KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS=0 \
  -e KAFKA_AUTO_CREATE_TOPICS_ENABLE=false apache/kafka:4.4.0)
trap 'docker stop "$broker" >/dev/null' EXIT
for attempt in {1..20}; do
  if docker exec "$broker" /opt/kafka/bin/kafka-topics.sh --bootstrap-server 127.0.0.1:19095 --list >/dev/null 2>&1; then
    node --test tests/broker.mjs
    exit 0
  fi
  sleep 1
done
exit 1

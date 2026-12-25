import { createKafka, topics } from "./client.ts";

const admin = createKafka("dime-setup").admin();
const names = Object.values(topics);
try {
  await admin.connect();
  const existing = await admin.listTopics();
  const missing = names.filter(name => !existing.includes(name));
  if (missing.length) {
    await admin.createTopics({
      waitForLeaders: true,
      topics: missing.map(topic => ({
        topic, numPartitions: 3, replicationFactor: 1,
        configEntries: [{ name: "retention.ms", value: "86400000" }],
      })),
    });
  }
  const metadata = await admin.fetchTopicMetadata({ topics: names });
  for (const name of names) {
    const topic = metadata.topics.find(item => item.name === name);
    if (!topic || topic.partitions.length !== 3 ||
        topic.partitions.some(p => p.leader < 0 || p.replicas.length !== 1)) {
      throw new Error("Expected three healthy single-replica partitions for " + name);
    }
    console.log(name, missing.includes(name) ? "created" : "ready", "with 3 partitions");
  }
} finally {
  await admin.disconnect();
}

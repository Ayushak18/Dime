import { randomUUID } from "node:crypto";
import { command, orderInput, topics, type Command } from "@dime/event-contracts";
import kafkaJS, { type Kafka } from "kafkajs";

type Payload<T> = Extract<Command, { type: T }>["payload"];
type Receipt = { commandId: string; status: "PENDING" };
const topic = topics.commands;

// Only trusted adapters construct commands. Never spread an HTTP body into the envelope.
function prepare(source: Command["source"], type: Command["type"], idempotencyKey: string, payload: unknown) {
  const parsed = command.parse({
    source,
    type,
    payload,
    idempotencyKey,
    version: 1,
    commandId: randomUUID(),
    receivedAt: new Date().toISOString(),
  });
  Object.freeze(parsed.payload);
  if (parsed.type === "PlaceOrder") Object.freeze(parsed.payload.terms);
  return Object.freeze(parsed);
}

export const commands = {
  place(userId: string, key: string, body: unknown) {
    return prepare("api", "PlaceOrder", key, { ...orderInput.parse(body), userId, orderId: randomUUID() });
  },
  cancel(userId: string, key: string, orderId: string) {
    return prepare("api", "CancelOrder", key, { userId, orderId });
  },
  credit(key: string, payload: Payload<"CreditWallet">) {
    return prepare("accounts", "CreditWallet", key, payload);
  },
  quote(key: string, payload: Payload<"UpdateMarketPrice">) {
    return prepare("simulator", "UpdateMarketPrice", key, payload);
  },
};

export class IntakeUnavailable extends Error {}
export class AppendUnconfirmed extends Error {
  constructor(
    readonly commandId: string,
    cause: unknown,
  ) {
    super("Kafka acknowledgement unknown", { cause });
  }
}

type Entry = {
  key: string;
  value: string;
  resolve: (receipt: Receipt) => void;
  reject: (error: Error) => void;
};

export async function openIntake(kafka: Kafka, capacity = 512) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("Invalid intake capacity");
  const admin = kafka.admin();
  try {
    await admin.connect();
    if (!(await admin.listTopics()).includes(topic)) throw new Error("Missing command topic");
    const metadata = await admin.fetchTopicMetadata({ topics: [topic] });
    const partitions = metadata.topics.find((t) => t.name === topic)?.partitions;
    if (partitions?.length !== 1 || partitions[0].partitionId !== 0)
      throw new Error("Command topic requires exactly one partition");
  } finally {
    await admin.disconnect();
  }

  const producer = kafka.producer({
    idempotent: true,
    maxInFlightRequests: 1,
    allowAutoTopicCreation: false,
    createPartitioner: kafkaJS.Partitioners.DefaultPartitioner,
    retry: { retries: 4 },
  });
  try {
    await producer.connect();
  } catch (error) {
    await producer.disconnect();
    throw error;
  }

  const queue: Entry[] = [];
  let pending = 0;
  let paused = false;
  let failed = false;
  let draining: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  async function drain() {
    while (queue.length) {
      const batch = queue.splice(0, 64);
      try {
        const records = await producer.send({
          topic,
          acks: -1,
          timeout: 5000,
          messages: batch.map(({ key, value }) => ({ key, value, partition: 0 })),
        });
        if (
          records.length !== 1 ||
          records[0].partition !== 0 ||
          records[0].topicName !== topic ||
          records[0].errorCode !== 0 ||
          !/^\d+$/.test(records[0].baseOffset ?? "")
        )
          throw new Error("Invalid broker acknowledgement");
        for (const item of batch) item.resolve({ commandId: item.key, status: "PENDING" });
      } catch (cause) {
        // Never let later commands overtake a batch whose outcome is unknown.
        failed = true;
        for (const item of batch) item.reject(new AppendUnconfirmed(item.key, cause));
        for (const item of queue.splice(0)) item.reject(new IntakeUnavailable("Intake halted before send"));
        pending = 0;
        break;
      }
      pending -= batch.length;
    }
    draining = undefined;
  }

  return {
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    async submit(input: Command): Promise<Receipt> {
      if (paused || failed || closing || pending >= capacity)
        throw new IntakeUnavailable("Intake unavailable before send");
      const parsed = command.parse(input);
      const value = JSON.stringify(parsed);
      if (Buffer.byteLength(value) > 4096) throw new RangeError("Oversized command");
      return new Promise((resolve, reject) => {
        pending++;
        queue.push({ key: parsed.commandId, value, resolve, reject });
        draining ??= Promise.resolve().then(drain);
      });
    },
    close() {
      closing ??= Promise.resolve(draining).then(() => producer.disconnect());
      return closing;
    },
  };
}

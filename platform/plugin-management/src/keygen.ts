import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "der" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" }
});

const argumentIndex = process.argv.indexOf("--out-dir");
const outputDirectory = argumentIndex >= 0 ? process.argv[argumentIndex + 1] : undefined;
if (outputDirectory) {
  const directory = resolve(outputDirectory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "signing-key.pem"), privateKey, { mode: 0o600, flag: "wx" });
  writeFileSync(join(directory, "signing-public.key"), Buffer.from(publicKey).toString("base64") + "\n", {
    mode: 0o644,
    flag: "wx"
  });
  console.log(`Created signing-key.pem and signing-public.key in ${directory}.`);
  console.log("Protect the private key and distribute only the public key.");
} else {
  console.log("Private signing key (protect it; do not commit it or place it in an image):");
  console.log(privateKey);
  console.log("Public key to set as PLATFORM_PUBLIC_KEY in each customer instance:");
  console.log(Buffer.from(publicKey).toString("base64"));
}

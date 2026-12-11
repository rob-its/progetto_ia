import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { pluginClient } from "@progetto/plugin-sdk";

function ReferencePlugin() {
  const [customers, setCustomers] = useState<unknown>();
  const [error, setError] = useState("");

  useEffect(() => {
    void pluginClient.list("customers", { limit: "10" })
      .then(setCustomers)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Request failed."));
  }, []);

  return (
    <main style={{ padding: 28, color: "#20352a", fontFamily: "Segoe UI, sans-serif" }}>
      <div style={{ color: "#688675", fontSize: 10, fontWeight: 700, letterSpacing: ".14em" }}>
        REFERENCE PLUGIN
      </div>
      <h2 style={{ margin: "9px 0", fontSize: 21 }}>Customer data check</h2>
      <p style={{ color: "#748179", fontSize: 13 }}>
        This first-party plugin requests a fixed customer resource through the core SDK.
      </p>
      {error ? (
        <p role="alert" style={{ color: "#a34235" }}>{error}</p>
      ) : customers === undefined ? (
        <p style={{ color: "#748179" }}>Loading customer data…</p>
      ) : (
        <pre style={{
          overflow: "auto",
          padding: 16,
          borderRadius: 9,
          background: "#f3f7f4",
          fontSize: 12
        }}>{JSON.stringify(customers, null, 2)}</pre>
      )}
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Plugin root element is missing");
createRoot(root).render(<ReferencePlugin />);

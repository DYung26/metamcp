# MCP tool-list partitioning

MetaMCP automatically groups a namespace's upstream servers into connector partitions. It targets at most 900 tools per partition, or a lower configured MCP tool cap. Each upstream server and its tools, prompts, and resources stay together. MetaMCP reserves space for admin tools on endpoints that enable them.

Keep the namespace's minimum partition count at 1 for automatic sizing. Set a higher minimum in the namespace editor if you want more partitions. Find the generated Streamable HTTP and SSE connector URLs on the Endpoints page. The original URL serves the first partition. Add the other URLs as separate connectors in your client when they appear.

```text
https://YOUR_METAMCP_HOST/metamcp/YOUR_ENDPOINT/mcp
https://YOUR_METAMCP_HOST/metamcp/YOUR_ENDPOINT/mcp?toolPartition=1
https://YOUR_METAMCP_HOST/metamcp/YOUR_ENDPOINT/mcp?toolPartition=2
```

Indexes are zero-based. Existing clients may still send `toolPartitions` with the effective count or the configured minimum. New sessions use the current inventory. If the namespace changes, reconnect affected clients to refresh their assignments.

If one upstream server alone exceeds the hard tool cap, MetaMCP gives it a dedicated partition and logs when tool definitions are omitted. Disable enough tools on that server to bring it under the hard cap.

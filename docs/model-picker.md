# Chat model presentation and Automatic

The model catalog remains the source of truth. `metadata.pickerFeatured`,
`pickerOrder`, and the optional `pickerNote: "legacy"` control presentation only.
Review these fields when adding a supported model so each provider's current
families remain featured. Keep genuinely useful legacy exceptions short.
Unfeatured models remain executable and discoverable under More models. Do not
add redirects or change defaults just to simplify a picker.

`cortex-agent-chat` is displayed as Automatic. Its curated members are GPT 6.1
Sol, GPT 6 Astra, and Gemini 4 Argon. `selection: "fastest"` chooses the lowest
recent average probe time among configured, healthy members; it does not use the
20 percent priority tolerance of other groups. Measurements expire after 30
minutes. Without usable measurements the configured fallback order applies.
Its advertised reasoning levels are the shared low, medium, and high settings.

`sys_model_metadata(includePerformance: true)` adds safe, process-local probe
summaries. They measure time to the first streaming byte of small background
probes, not first answer text, answer quality, tokens per second, or total
completion time. No request is issued by reading metadata. Unsampled models
have an unknown status. Clients must honor `expiresAt` and preserve list order
when refreshing. The existing sampler cadence and limits are unchanged.

Metadata must import the request executor through `@aj-archipelago/cortex`,
matching the server. Deployment ZIPs expand the local dependency symlink into
a second copy; importing the vendor path would read a separate, empty monitor.
To exercise that packaging boundary locally:

```sh
NODE_OPTIONS=--preserve-symlinks CORTEX_CONFIG_FILE=./config/default.json npm test -- tests/quick/sys_model_metadata.test.js --match='picker reads probes from the active server runtime'
```

Preserve concrete model IDs, endpoint configuration, and existing redirects
when changing presentation or group membership. Validate existing saved choices
against the executable catalog, not only the featured list.

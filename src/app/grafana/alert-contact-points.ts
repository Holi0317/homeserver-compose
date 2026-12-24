import type { FileResource } from "../../resource/file.ts";

/** Port of models/apps/grafana/alert-contact-points.yaml. Stays on the
 * {{secret:}} file path (lab-27i sanctioned fallback): grafana's
 * provisioning env expansion re-types purely numeric values, so the
 * numeric telegram chat id cannot ride an env var. */
export const alertContactPoints: FileResource = {
  key: "/etc/grafana/provisioning/alerting/contact-points.yaml",
  spec: {
    ssh: "athena",
    owner: "65534",
    group: "65534",
    mode: "0600",
    secretReferences: {
      telegramBotToken: "op://homelab/telegram.bot-token/password",
      telegramChatId: "op://homelab/telegram.chat-id/password",
    },
    content: `apiVersion: 1

contactPoints:
  - orgId: 1
    name: telegram
    receivers:
      - uid: telegram-receiver
        type: telegram
        disableResolveMessage: false
        settings:
          bottoken: '{{secret:telegramBotToken}}'
          chatid: '{{secret:telegramChatId}}'
          message: '{{ template "default.message" . }}'
`,
  },
};

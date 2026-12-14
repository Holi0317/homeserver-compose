import type { FileResource } from "../../resource/file.ts";

/** Port of models/apps/grafana/alert-contact-points.yaml. */
export const alertContactPoints: FileResource = {
  key: "/etc/grafana/provisioning/alerting/contact-points.yaml",
  spec: {
    ssh: "athena",
    sudo: true,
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

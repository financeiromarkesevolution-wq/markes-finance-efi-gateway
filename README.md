# markes-finance-efi-gateway

Gateway mTLS para a API Efí (Cobranças + Pix), usado pelo sistema **Markes Finance**.
A API do Efí exige certificado de cliente em toda chamada; este serviço guarda o certificado
e expõe rotas JSON simples para a aplicação chamar.

## Rotas

Todas exigem o header `x-api-key` quando `GATEWAY_API_KEY` está definido.

- `GET /health` — status do serviço.
- `POST /boleto` — `{ amount_cents, expire_at, description, external_id, customer:{ name, cnpj|cpf, email, phone } }`
- `GET /boleto/{charge_id}` — situação do boleto (pago ou não).
- `PUT /boleto/{charge_id}/cancelar` — cancela o boleto.
- `POST /pix` — `{ txid, amount_cents, expiracao, descricao, devedor:{ nome, cpf|cnpj } }`
- `GET /pix/{txid}` — situação da cobrança Pix e código copia e cola.
- `PUT /webhook/pix` — `{ chave, url }` registra a URL de notificação de Pix no Efí.
- `GET /webhook/pix?chave=` — consulta a URL registrada.

## Variáveis de ambiente

| Variável | Descrição |
| --- | --- |
| `EFI_ENV` | `prod` ou `hml` |
| `EFI_CLIENT_ID` | Client ID da aplicação Efí |
| `EFI_CLIENT_SECRET` | Client Secret da aplicação Efí |
| `EFI_CERT_B64` | certificado (PEM) em base64 |
| `EFI_KEY_B64` | chave privada (PEM) em base64 |
| `EFI_PIX_KEY` | chave Pix que recebe as cobranças |
| `GATEWAY_API_KEY` | token exigido no header `x-api-key` |

## Deploy no Render

1. Repositório no GitHub com estes arquivos.
2. Render → New → Web Service → Node → plano Free.
3. Build: `npm install` · Start: `npm start`.
4. Preencha as variáveis acima.
5. `GET /health` deve responder `{"ok":true,...}`.

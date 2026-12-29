# Dados do painel do site da Upside

Este repositório guarda só o arquivo `dados.enc.json`, **criptografado** (AES-256-GCM, chave derivada da senha do painel com PBKDF2-SHA256, 600 mil iterações). Sem a senha, o arquivo não diz nada.

- A página que abre os dados: https://www.upsidenegociosdigitais.com.br/painel
- `coletar.mjs` lê GA4 (propriedade 571848812) e Search Console (sc-domain:upsidenegociosdigitais.com.br) com a conta de serviço `painel-site@kaptar-upside` (só leitura), e roda todo dia às 6h (Brasília) pelo GitHub Actions.
- Segredos do repositório: `GOOGLE_SA_JSON` (chave da conta de serviço) e `PAINEL_SENHA`.
- Rodar na mão: Actions → "Coletar dados do painel" → Run workflow.
- Trocar a senha: atualizar o segredo `PAINEL_SENHA` e rodar o workflow; a senha antiga para de funcionar.

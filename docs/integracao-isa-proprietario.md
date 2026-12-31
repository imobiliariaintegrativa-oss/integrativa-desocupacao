# Integração da Isa com o painel: comunicação com o proprietário (V58)

A Isa (atendimento digital) dispara os comunicados ao proprietário pela API oficial do WhatsApp do fixo (17) 3281-4600. O painel **não dispara mensagens** e **não guarda token da Meta**. Ele guarda os campos, a prévia, o status e o histórico.

A Isa pode ler e atualizar esses dados pelas rotas abaixo, ou a equipe pode registrar à mão na janela 👤 do contrato. Nos dois casos, o painel registra no histórico quem fez e quando.

## Autenticação

Use o usuário da Isa cadastrado no painel.

```
POST https://integrativa-desocupacao.onrender.com/api/auth/login
{ "email": "<e-mail da Isa>", "senha": "<senha>" }
→ { "sucesso": true, "token": "..." }
```

Envie o token em todas as chamadas: `Authorization: Bearer <token>`. O token vale 12 horas. Depois disso, faça login de novo.

Guarde a senha da Isa só em variável de ambiente ou no cofre de segredos do sistema da Isa, nunca no código.

## Template

- Nome: `aviso_desocupacao_proprietario`
- Idioma: `pt_BR`
- Categoria: UTILITY
- Botões de resposta rápida: "Autorizo anunciar", "Quero ajustar o valor", "Falar com a equipe"

Parâmetros do corpo, nesta ordem:

| # | Parâmetro | Campo no painel |
|---|---|---|
| 1 | Nome do proprietário | Dados do proprietário → Nome |
| 2 | Código do imóvel | Código do imóvel (padrão: número do contrato) |
| 3 | Bairro • Cidade | Bairro e Cidade |
| 4 | Data prevista de entrega das chaves (dd/mm/aaaa) | Entrega das chaves prevista (o mesmo campo do contrato) |
| 5 | Último aluguel | Último aluguel |
| 6 | Encargos | IPTU e Condomínio (vazio = "sem IPTU/condomínio") |
| 7 | Novo aluguel sugerido | Novo aluguel sugerido (vazio = o último aluguel) |

## Rotas

### Fila de pendentes

Desocupações comunicadas sem comunicado enviado ao proprietário.

```
GET /api/proprietario/comunicados/pendentes
→ { total, contratos: [ { id, contrato, endereco, comunicadoEm, para, parametros: [7 textos], campos, faltando: [...], pronto } ] }
```

Dispare só os contratos com `pronto: true`. Nos demais, `faltando` diz o que a equipe precisa preencher.

### Parâmetros de um contrato

```
GET /api/contracts/:id/proprietario/comunicado
→ { id, contrato, para: "5517999999999", parametros: [...], faltando: [...], pronto, marco: { status, enviadoEm, ... }, template }
```

### Registrar o disparo

```
POST /api/contracts/:id/proprietario/marcos/comunicado/envio
{ "canal": "whatsapp-api", "enviadoEm": "2027-01-05T14:30:00-03:00" }
```

- `enviadoEm` é opcional. Se faltar, vale o horário da chamada.
- No canal `whatsapp-api`, o painel recusa o registro (erro 400 com `faltando`) se algum dado obrigatório estiver vazio.
- O status vai para `enviado`, e o histórico ganha o resumo: "Comunicado de desocupação enviado pela API do fixo (17) 3281-4600 em dd/mm/aaaa às hh:mm para …".

### Registrar a resposta do proprietário

```
POST /api/contracts/:id/proprietario/marcos/comunicado/resposta
{ "resposta": "Autorizo anunciar", "respondidoEm": "2027-01-05T16:02:00-03:00" }
→ { status }
```

| Resposta | Status |
|---|---|
| "Autorizo anunciar" | `autorizado` (também marca "Autorizou divulgar" em Nova locação) |
| "Quero ajustar o valor" | `quer_ajustar_valor` (também marca "Quer ajustar") |
| "Falar com a equipe" | `falar_com_equipe` |
| Qualquer texto livre | `falar_com_equipe` (a equipe precisa ler) |

A comparação ignora maiúsculas, acentos e pontuação.

### Marcos seguintes

Cada marco tem o próprio status e a própria resposta. Use o mesmo par de rotas, trocando o marco na URL:

- `vistoria`: chaves recebidas / resultado da vistoria
- `anuncio`: anúncio ativado para nova locação. O link e o valor vêm de `relocacao.linkAnuncio` e `relocacao.valorAnuncio`.
- `visita`: visita realizada / proposta recebida. Mande o resumo em `detalhe`.

```
POST /api/contracts/:id/proprietario/marcos/anuncio/envio    { "canal": "whatsapp-api", "detalhe": "..." }
POST /api/contracts/:id/proprietario/marcos/anuncio/resposta { "resposta": "..." }
```

Nesses marcos, uma resposta leva o status a `respondido`.

Canais aceitos: `whatsapp-api`, `whatsapp`, `email`, `telefone`, `manual`.

### Corrigir um registro feito por engano

```
POST /api/contracts/:id/proprietario/marcos/:marco/desfazer
```

O marco volta a `nao_enviado`. O histórico não é apagado: ganha um registro do ajuste.

## Alertas no painel

- Desocupação comunicada sem comunicado enviado: contador "📨 Sem comunicado ao proprietário" no dashboard, que filtra a lista.
- Comunicado enviado há mais de 2 dias úteis sem resposta: aparece em Atenção hoje, no resumo diário por e-mail e no selo do cartão (para o remarketing).

## Textos

O texto da mensagem é o do template aprovado na Meta. No painel, a prévia usa um texto que o administrador pode colar na janela 👤 → "Texto do modelo aprovado na Meta".

Não incluir nas mensagens ao proprietário: taxa de administração, taxa de intermediação nem isenção de multa. Tom profissional e natural, sem "desculpe o transtorno".

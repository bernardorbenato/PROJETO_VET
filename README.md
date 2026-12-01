# Portal de Exames · ambiente de teste

Requer Node.js 25, sem dependências externas. Na pasta `portal-vet-teste`, execute `node server.mjs` e abra http://127.0.0.1:4177. Ctrl+C encerra o servidor. Os cadastros ficam em `data/teste.sqlite`.

A senha de todas as contas de demonstração é `teste-vet-2027`. Use somente dados e arquivos fictícios. Para testar o primeiro laudo, use `amostras/laudo-ficticio.pdf` e, se quiser testar ampliação, uma imagem fictícia JPG, PNG ou WebP.

1. Entre como Veterinária. Crie um ultrassom fictício para Ekovet e publique o PDF.
2. Saia e entre como Ekovet. Abra o exame e o PDF.
3. Entre como Outra clínica e tente abrir o mesmo endereço de exame e de arquivo. Ambos devem retornar 404.
4. Volte à conta Veterinária, abra o histórico do animal e registre outro exame usando o cadastro existente.

Para testar com um iPad ou celular na mesma rede privada, execute `$env:VET_TEST_HOST = '0.0.0.0'; node server.mjs` no PowerShell e abra `http://IP-DO-PC:4177` no outro aparelho. O servidor usa HTTP e credenciais de demonstração. Use apenas em rede privada e com dados fictícios. Depois, encerre o servidor e execute `Remove-Item Env:VET_TEST_HOST` para voltar ao modo local.

Este marco cobre cadastro rápido, pedidos, publicação, substituição e consulta de laudos e imagens, histórico e isolamento por conta. WhatsApp e financeiro ficam para as próximas etapas.


## Prontuário e tutores

Em **Tutores**, cadastre ou busque pelo nome ou telefone. Abra a ficha para ver os animais e os exames de cada um. Use **Registrar exame** para aproveitar o tutor, ou abra a ficha do animal e use **Registrar outro exame**. Na lista de exames, **Abrir prontuário** mostra o motivo e os exames anteriores disponíveis para a conta. Abra a página do PDF pelo botão **Abrir laudo**.

Se a porta 4177 estiver em uso por outra instância, feche-a ou defina VET_TEST_PORT para 4179 antes de iniciar.

## Correção de PDF publicado

Na conta **Veterinária**, abra o prontuário, use **Abrir laudo**, selecione o **PDF corrigido** na seção **Substituir PDF** e confirme. A clínica autorizada abre o PDF corrigido pelo mesmo prontuário e pelo mesmo endereço do arquivo, ao reabri-lo. O exame mantém seus dados, posição na lista e histórico. As imagens anexadas continuam com o mesmo conteúdo e os mesmos links; somente o PDF é trocado. A versão anterior do PDF não fica disponível.

O servidor recebe o envio completo antes de validar o tipo, a assinatura inicial e o marcador final do PDF. Essa verificação rejeita arquivos vazios, de outro tipo e PDFs sem o início ou o final esperado; não equivale à validação de toda a estrutura interna de um PDF. O limite continua sendo 25 MB por envio. Falha de validação, upload interrompido antes da gravação ou erro na transação preservam o PDF anterior. Se o envio já foi gravado e apenas a resposta se perder, reabra o laudo para conferir o resultado antes de tentar novamente.

Para executar os testes locais, use `node --test tests/substituir-laudo.test.mjs`. Eles iniciam uma cópia temporária do servidor com banco e arquivos fictícios, sem usar `data/teste.sqlite` do projeto. As verificações cobrem troca dos bytes por HTTP, histórico e imagens, envio inválido e interrompido, falha de gravação, permissões e HTTP 404 por links diretos de outra clínica.

**Teste no iPad: pendente.** Validar seleção do PDF, envio, reabertura do laudo corrigido e recuperação após perda de conexão. A validação no celular da clínica também permanece pendente.

## Desenvolvimento com o Codex no VS Code

1. Abra a pasta raiz do projeto em **Arquivo → Abrir Pasta**.
2. Abra o painel **Codex** e peça que ele leia o [AGENTS.md](AGENTS.md), este README e o [contexto do projeto](docs/projeto.md).
3. Revise o plano antes de aprovar as mudanças. Depois, revise o diff e os resultados dos testes no painel **Controle do Código-Fonte**.
4. Autorize commit e push quando estiver satisfeito com a entrega. O Codex deve apresentar no chat um relatório da versão após cada commit.

O repositório é público. Use somente dados fictícios e confira a seleção de arquivos antes de publicar.

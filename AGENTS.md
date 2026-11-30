# Instruções para o Codex

## Antes de trabalhar

- Leia o README e [docs/projeto.md](docs/projeto.md). Consulte o código atual e o estado do Git antes de propor mudanças.
- Mostre ao Bernardo o objetivo, os arquivos que pretende alterar e como vai testar. Aguarde a aprovação do plano antes de editar. Se a tarefa crescer, peça aprovação para o escopo adicional.
- Faça uma entrega funcional por vez. Explique as decisões técnicas em português, com exemplos do próprio projeto quando ajudarem. Preserve os fluxos em funcionamento e as alterações locais do Bernardo.

## Antes de finalizar

- Revise o diff completo. Confira o fluxo normal, os estados vazios, as falhas recuperáveis e os dados já existentes. Quando a mudança envolver mais de um perfil, valide tanto o acesso permitido quanto o negado, inclusive por URL direta quando houver arquivos.
- Execute as verificações pertinentes. Para mudanças no servidor atual, use `node --check server.mjs` e teste o fluxo alterado com dados fictícios. Informe quais verificações passaram, falharam ou ficaram pendentes. Use teste no iPad ou celular para validar o uso nesses aparelhos quando estiverem disponíveis.
- Mantenha o README fiel à versão: requisitos, instalação, execução, instruções de uso e limitações. Atualize `docs/projeto.md` quando uma decisão de produto mudar.
- Mostre o resumo do diff, as verificações e os arquivos que seriam incluídos no commit. Faça commit somente com autorização do Bernardo. Faça push somente com autorização do Bernardo para publicar aquela entrega. Antes do push, confirme destino, branch, arquivos rastreados e commits que serão enviados.

## O que entra no GitHub

- Inclua código e documentação necessários, configurações sem segredos e amostras fictícias aprovadas para o projeto.
- Mantenha fora do Git senhas de produção, tokens, arquivos de ambiente locais, `node_modules`, caches, logs, bancos, backups e arquivos enviados ao aplicativo. Use apenas dados inventados em código, testes, exemplos, mensagens, prints e relatórios. Isso inclui nomes, telefones, laudos e imagens de exame.
- Revise a lista e o diff de staging com `git diff --cached --name-status` e `git diff --cached`. Um padrão no `.gitignore` só vale para arquivos não rastreados. Se encontrar conteúdo sensível já rastreado, interrompa a publicação e informe o Bernardo sem reproduzir o conteúdo.

## Relatório após cada commit

Envie no chat do Codex um relatório com:

1. Hash e título do commit.
2. **Versão atual:** tudo que já funciona, agrupado por perfil ou fluxo. Inclua também funções de commits anteriores.
3. **Mudanças deste commit:** o que entrou e os arquivos principais.
4. **Verificação:** comandos e cenários testados, resultado e pendências.
5. **Como usar:** comandos ou passos que o Bernardo pode reproduzir.
6. **Publicação:** branch e situação do push. Inclua o link quando a publicação tiver sido confirmada.

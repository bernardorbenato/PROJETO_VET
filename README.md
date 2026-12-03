# Portal de Exames · ambiente de teste

Requer Node.js 25 e npm. Na pasta `portal-vet-teste`, execute `npm ci` para instalar as versões registradas no lockfile. Depois execute `node server.mjs` e abra http://127.0.0.1:4177. Ctrl+C encerra o servidor. Os cadastros ficam em `data/teste.sqlite`.

A senha de todas as contas de demonstração é `teste-vet-2027`. Use somente dados e arquivos fictícios. Para testar o primeiro laudo, use `amostras/laudo-ficticio.pdf` e, se quiser testar ampliação, uma imagem fictícia JPG, PNG ou WebP.

1. Entre como Veterinária. Crie um ultrassom fictício para Ekovet e publique o PDF.
2. Saia e entre como Ekovet. Abra o exame e o PDF.
3. Entre como Outra clínica e tente abrir o mesmo endereço de exame e de arquivo. Ambos devem retornar 404.
4. Volte à conta Veterinária, abra o histórico do animal e registre outro exame usando o cadastro existente.

Para testar com um iPad ou celular na mesma rede privada, execute `$env:VET_TEST_HOST = '0.0.0.0'; node server.mjs` no PowerShell e abra `http://IP-DO-PC:4177` no outro aparelho. O servidor usa HTTP e credenciais de demonstração. Use apenas em rede privada e com dados fictícios. Depois, encerre o servidor e execute `Remove-Item Env:VET_TEST_HOST` para voltar ao modo local.

Este marco cobre cadastro rápido, pedidos, publicação, substituição e consulta de laudos e imagens, histórico, isolamento por conta e consulta financeira mensal com baixa de exames selecionados e correção individual de recebimentos e exportação do fechamento mensal em PDF pela veterinária. WhatsApp e as demais funções financeiras ficam para as próximas etapas.


## Prontuário e tutores

Em **Tutores**, cadastre ou busque pelo nome ou telefone. Abra a ficha para ver os animais e os exames de cada um. Use **Registrar exame** para aproveitar o tutor, ou abra a ficha do animal e use **Registrar outro exame**. Na lista de exames, **Abrir prontuário** mostra o motivo e os exames anteriores disponíveis para a conta. Abra a página do PDF pelo botão **Abrir laudo**.

Se a porta 4177 estiver em uso por outra instância, feche-a ou defina VET_TEST_PORT para 4179 antes de iniciar.

## Veterinário solicitante do exame

No novo pedido, **Conta solicitante** define a clínica, a conta do veterinário autônomo ou o atendimento direto ao tutor. **Nome do veterinário solicitante (opcional)** é um dado separado, que não concede acesso nem muda a conta responsável pelo exame.

Somente a conta **Veterinária** pode preencher, corrigir ou limpar esse nome. Para completar um exame antigo, abra o prontuário, informe o nome e use **Salvar veterinário solicitante**. Deixe o campo vazio para limpar. A edição também funciona após publicar o laudo e registrar o recebimento; altera somente o nome, preservando prontuário, histórico, PDFs, imagens, acesso e todos os dados financeiros, inclusive UUID e data da baixa.

O servidor remove espaços das pontas, normaliza os acentos e aceita até **100 caracteres**, sem truncar nomes maiores. Valores duplicados, arquivos no lugar do texto e quebras de linha são recusados. Na migração, exames existentes começam sem nome cadastrado, sem deduzir o profissional pela conta, pelo motivo ou pelo laudo. Um pedido direto ao tutor pode continuar sem veterinário solicitante.

O prontuário e a página do laudo mostram o nome para as contas que já podem consultar o exame; os controles de edição ficam exclusivos da veterinária responsável. A exportação financeira usa esse mesmo campo e mostra **Não cadastrado** quando ele está vazio. Após uma edição, gere outro relatório para obter o nome atualizado; PDFs baixados anteriormente mantêm seu conteúdo.

## Correção de PDF publicado

Na conta **Veterinária**, abra o prontuário, use **Abrir laudo**, selecione o **PDF corrigido** na seção **Substituir PDF** e confirme. A clínica autorizada abre o PDF corrigido pelo mesmo prontuário e pelo mesmo endereço do arquivo, ao reabri-lo. O exame mantém seus dados, posição na lista e histórico. As imagens anexadas continuam com o mesmo conteúdo e os mesmos links; somente o PDF é trocado. A versão anterior do PDF não fica disponível.

O servidor recebe o envio completo antes de validar o tipo, a assinatura inicial e o marcador final do PDF. Essa verificação rejeita arquivos vazios, de outro tipo e PDFs sem o início ou o final esperado; não equivale à validação de toda a estrutura interna de um PDF. O limite continua sendo 25 MB por envio. Falha de validação, upload interrompido antes da gravação ou erro na transação preservam o PDF anterior. Se o envio já foi gravado e apenas a resposta se perder, reabra o laudo para conferir o resultado antes de tentar novamente.

Para executar os testes locais, use `node --test tests/substituir-laudo.test.mjs`. Eles iniciam uma cópia temporária do servidor com banco e arquivos fictícios, sem usar `data/teste.sqlite` do projeto. As verificações cobrem troca dos bytes por HTTP, histórico e imagens, envio inválido e interrompido, falha de gravação, permissões e HTTP 404 por links diretos de outra clínica.

**Teste no iPad: pendente.** Validar seleção do PDF, envio, reabertura do laudo corrigido e recuperação após perda de conexão. A validação no celular da clínica também permanece pendente.

## Financeiro por clínica e mês

Entre como **Veterinária** e abra **Financeiro**. Escolha a clínica e o mês de realização. Os totais **Total conferido**, **Recebido** e **Em aberto** se referem aos exames realizados no mês selecionado, independentemente da data da baixa ou da publicação do laudo. Um exame de dezembro recebido em janeiro aparece como recebido no fechamento de dezembro. A tela e as ações financeiras são exclusivas da veterinária; clínicas e veterinários autônomos recebem HTTP 404 ao tentar essas rotas.

Todos os exames antigos e os novos pedidos começam **A conferir**, sem valor, data de realização ou baixa presumidos. Essa lista é exibida por clínica, inclui todos os meses, fica fora dos totais e não permite baixa. Abra o prontuário e, em **Financeiro do exame**, informe a data de realização, o valor acordado e a situação confirmada (**Em aberto** ou **Já recebido**). A data de criação do pedido é preservada. Os valores são guardados em centavos inteiros; use vírgula ou ponto decimal, até duas casas e sem separador de milhar. Zero só é considerado quando informado e confirmado.

Para receber parte do mês, marque somente os exames pagos e use **Dar baixa nos selecionados**. Cada exame marcado é quitado integralmente. A validação de todos os IDs, clínica, mês, situação e revisão dos dados acontece no servidor, dentro da mesma transação. Os valores e as datas de realização devem continuar correspondendo aos exibidos quando o formulário foi aberto. Alterar valor ou data em outra requisição invalida o formulário antigo, que recebe HTTP 409 sem baixar nenhum exame; após recarregar a tela, a veterinária pode conferir os dados atuais e enviar novamente. Se qualquer exame for inválido ou uma gravação falhar, nenhuma alteração do lote é mantida. Repetir uma baixa não duplica valores nem altera o estado ou a data dos exames já recebidos; em uma seleção mista, apenas os exames ainda em aberto são atualizados.

A data da baixa é a data em que o recebimento foi registrado no sistema, inclusive na conferência de um exame antigo já recebido. Ela não pretende reconstruir uma data histórica desconhecida de pagamento. Enquanto recebido, o exame fica bloqueado para edição dos dados financeiros. Para corrigir o registro de recebimento, use a ação individual de desfazer baixa descrita abaixo. Prontuário, PDFs, imagens e ordenação dos exames não são modificados pela conferência ou pela baixa.

Execute `node --test` para rodar os testes de Financeiro e de substituição de PDF. Eles usam cópias temporárias do servidor e bancos fictícios, sem alterar o banco do projeto. A validação do Financeiro no iPad permanece **pendente**, incluindo filtro mensal, conferência, seleção dos exames, baixa e recuperação após perda de conexão.

## Exportar fechamento mensal em PDF

Na conta **Veterinária**, abra **Financeiro**, escolha a clínica e o mês de realização e use **Exportar PDF**. O botão envia os filtros selecionados, mesmo antes de usar **Consultar**. O arquivo é baixado como `fechamento-CLINICA-AAAA-MM.pdf`, com identificação da clínica, mês, data de geração, páginas numeradas e cabeçalhos repetidos.

O relatório apresenta data de realização, tutor, veterinário solicitante, valor e situação. Data, valor e situação vêm da conferência financeira; o nome do tutor vem do cadastro do animal, como na tela. O nome do veterinário vem do campo opcional do exame; se estiver vazio, a coluna mostra **Não cadastrado**. A **Conta solicitante** continua definindo o acesso ao exame e não substitui o nome do profissional.

Tela e PDF usam a mesma consulta, ordenação por realização e ID e cálculo dos totais em centavos inteiros. Os totais **Total conferido**, **Recebido** e **Em aberto** seguem o mês de realização, incluindo exames recebidos em outro mês. Exames **A conferir** ficam fora das linhas e dos totais, com uma nota explicativa no PDF. Um mês vazio gera um PDF com mensagem explícita e totais zerados.

A geração consulta o estado atual, sem gravar o relatório no banco nem alterar exames ou recebimentos. Após desfazer uma baixa, recarregue a tela e gere outro PDF; um arquivo já baixado permanece como estava na geração. A exportação é exclusiva da veterinária, inclusive por URL direta: clínicas e autônomos recebem HTTP 404, e uma sessão ausente recebe HTTP 401. A resposta não fica em cache.

O PDFKit está fixado em **0.21.0** para geração. As dependências de desenvolvimento **pdfjs-dist 6.5.438** e **@napi-rs/canvas 1.2.1** servem para analisar e renderizar os PDFs fictícios na verificação; as dependências transitivas também ficam no lockfile. Execute `npm ci` antes de `node --test`. A suíte financeira cria uma cópia temporária do servidor em `.cache/`, pasta ignorada pelo Git sob a raiz do projeto. Essa cópia usa as dependências instaladas no projeto pela resolução normal do Node e mantém o banco fictício separado de `data/teste.sqlite`, o banco local.

Os testes verificam totais após correção de baixa, filtro e ordenação, mês vazio, nomes longos e acentos, várias páginas, campos ausentes, permissões e filtros inválidos. Também cobrem cadastro e edição do veterinário solicitante, limite de 100 caracteres no servidor, limpeza do nome, atendimento direto ao tutor sem nome, migração, reinício e falha recuperável. A edição após publicação e recebimento preserva arquivos por HTTP, histórico, acesso, valores, totais, revisão financeira e identidade da baixa. A revisão visual local do PDF fictício com 72 exames em oito páginas confirmou nomes completos de tutores e veterinários, acentos, cabeçalhos repetidos e ausência de cortes ou sobreposições. **Validação da exportação no iPad: pendente**, incluindo baixar, abrir, salvar e ler um relatório de várias páginas.

## Desfazer a baixa de um exame

Na conta **Veterinária**, abra o prontuário de um exame recebido. Em **Financeiro do exame**, confira os dados da baixa anterior, informe um motivo de até 1000 caracteres e use **Desfazer baixa deste exame**. O exame volta a **Em aberto**, mantendo a data de realização, o valor acordado, o prontuário e os arquivos. Os totais do mês de realização passam de recebido para em aberto nesse valor, sem alterar o total conferido.

O histórico **Correções de baixa**, disponível somente para a veterinária, registra o motivo, a data da correção, a conta responsável, o UUID da baixa anterior e seus dados de data, valor, realização e clínica. O histórico e a reabertura são gravados na mesma transação; uma falha preserva o recebimento e não deixa correção incompleta. Repetir a correção não altera o motivo nem a data da primeira execução. Se houver um novo recebimento, a solicitação antiga mantém esse novo recebimento, mesmo que as duas baixas tenham ocorrido no mesmo segundo.

Cada baixa recebe um UUID próprio. Na migração, os recebimentos existentes ganham identificadores sem alterar datas ou valores e sem criar correções retroativas. Os identificadores permanecem estáveis após reiniciar o servidor. Ao alterar o valor ou a data de realização, ou ao reabrir um exame, a revisão financeira avança: formulários antigos de **Dar baixa nos selecionados** ou **Já recebido** são recusados com HTTP 409, sem alterar nenhum exame do lote. Reabra a página para conferir o estado atual antes de enviar uma nova operação. Repetir uma baixa ainda vigente continua preservando seu estado, identificador e data.

Os testes com `node --test` incluem migração, permissões, totais, rollback, repetição da correção, recebimentos diferentes no mesmo segundo, reenvio de formulários antigos nos dois sentidos e lotes abertos pela tela antes de alterações de valor ou data em outra requisição. Também verificam a aplicação após recarregar e a preservação dos recebimentos ao repetir o formulário já aplicado. **Teste de desfazer baixa no iPad: pendente**, incluindo motivo, confirmação e recuperação após perda de conexão.

## Validação pela interface

No celular de desenvolvimento, o responsável pelo teste confirmou preencher, salvar, reabrir e limpar o nome de um exame existente, além de abrir a exportação financeira por clínica e mês. O cadastro de um novo pedido e o atendimento direto ao tutor nesse aparelho ainda precisam de validação manual; os dois caminhos passaram nos testes HTTP. No computador, a página de acesso foi aberta, mas a ferramenta interrompeu a automação por não conseguir confirmar a URL atual no Windows; o fluxo completo pela interface continua pendente. A inspeção visual do PDF foi concluída separadamente. O iPad e o celular da clínica continuam pendências do piloto.

## Desenvolvimento com o Codex no VS Code

1. Abra a pasta raiz do projeto em **Arquivo → Abrir Pasta**.
2. Abra o painel **Codex** e peça que ele leia o [AGENTS.md](AGENTS.md), este README e o [contexto do projeto](docs/projeto.md).
3. Revise o plano antes de aprovar as mudanças. Depois, revise o diff e os resultados dos testes no painel **Controle do Código-Fonte**.
4. Autorize commit e push quando estiver satisfeito com a entrega. O Codex deve apresentar no chat um relatório da versão após cada commit.

O repositório é público. Use somente dados fictícios e confira a seleção de arquivos antes de publicar.

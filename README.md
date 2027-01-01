# Portal de Exames · ambiente de teste

## Execução local

**Antes de iniciar com um banco existente**, leia [Migração cadastral e identificação dos exames](#migração-cadastral-e-identificação-dos-exames). A inicialização pode alterar a estrutura do banco selecionado. Faça e teste uma cópia de segurança antes da atualização.

O portal permite cadastrar tutores e animais, registrar exames, publicar laudos e acompanhar o fechamento financeiro por clínica. Use somente dados e arquivos fictícios. Consulte o [estado do projeto e as pendências de homologação](docs/projeto.md#estado-atual).

O campo `engines.node` do [package.json](package.json) declara `>=25`. O ambiente validado localmente usa Node.js 26.15.1 e npm 11.21.3. O piloto especifica Node.js 26.14.0.

Abra um terminal na raiz do clone, onde ficam `package.json` e `server.mjs`. Em uma instalação nova, execute os comandos abaixo em um terminal sem variáveis de produção ou do piloto.

```sh
npm ci
node server.mjs
```

Abra http://127.0.0.1:4177 e encerre o servidor com **Ctrl+C**. Por padrão, o modo `demo` usa o endereço de loopback e cria `data/teste.sqlite` na primeira execução. Os cadastros persistem entre reinícios. Para escolher outra porta, defina `VET_TEST_PORT` antes de iniciar o servidor.

### Marca local da Animagem

A tela de entrada funciona sem o arquivo comercial. Para usar a marca em outro computador autorizado, transfira o JPEG original por um canal privado. Na raiz do clone, crie a pasta `.local/branding/` e copie o arquivo como `animagem.jpeg`, sem conversão. Execute `git check-ignore -v .local/branding/animagem.jpeg` para confirmar a exclusão pelo Git. Não inclua a marca ou capturas em commits.

Reinicie o servidor após instalar, trocar ou remover o arquivo. Somente em modo `demo` com `VET_TEST_HOST` igual a `127.0.0.1` (padrão), a rota `GET /marca/animagem.jpeg` entrega a imagem local antes da autenticação. Qualquer usuário com acesso a esse servidor local pode visualizar a marca. O piloto, outros endereços e instalações sem um JPEG disponível exibem o nome Animagem em texto.

### Interface interna da Animagem

A navegação destaca a seção ativa. Use **Tab** para revelar **Pular para o conteúdo** e **Enter** para avançar até a área principal. No Financeiro, quando a tabela for mais larga que a tela, coloque o foco na região **Exames do mês selecionado** e use as setas horizontais. Em telas sensíveis ao toque, deslize dentro da tabela.

Os títulos das abas mostram apenas a área do portal. As páginas internas usam a identidade roxa mesmo sem a imagem comercial do login. As mensagens de sucesso, pendência e erro incluem texto além da cor.

### Testes automatizados

Depois de instalar as dependências, execute na mesma raiz:

```sh
node --check server.mjs
npm test
```

A suíte inclui três verificações do login com arquivos fictícios ou ausentes. Ela cria cópias temporárias e bancos fictícios. O subprocesso do piloto usa a configuração de rede descrita na [seção do piloto](#configuração-e-credenciais). As demonstrações particulares com dados pré-carregados ficam fora do repositório e são independentes da execução local.

### Primeiro teste manual

A senha comum das contas locais está definida no trecho de demonstração da função `authenticate` em [server.mjs](server.mjs). Para o primeiro laudo, use [o PDF fictício](amostras/laudo-ficticio.pdf) e, se desejar, uma imagem fictícia JPG, PNG ou WebP.

1. Entre como Veterinária. Crie um ultrassom fictício para Ekovet e publique o PDF.
2. Saia e entre como Ekovet. Abra o exame e o PDF.
3. Entre como Outra clínica e tente abrir o mesmo endereço de exame e de arquivo. Ambos devem retornar 404.
4. Volte à conta Veterinária, abra o histórico do animal e registre outro exame usando o cadastro existente.

## Cadastro de clínicas

Na conta **Veterinária**, abra **Clínicas**, informe nome, login e uma senha exclusiva com confirmação. Use apenas dados fictícios. O nome aceita até 100 caracteres. O login tem de 3 a 40 caracteres, começa com letra ou número e aceita letras sem acento, números, ponto, hífen e sublinhado. Maiúsculas e minúsculas são equivalentes. Os identificadores originais e o prefixo `cli_` são reservados. A senha deve ter de 12 a 256 caracteres e ser diferente da senha de demonstração.

Após salvar, confira a nova conta em **Exames → Novo exame** e **Financeiro**. O portal mostra nome e login nos seletores administrativos. Confira ambos antes de vincular o pedido. Cada cadastro cria uma conta compartilhada. Não há recuperação de senha nesta etapa.

Para testar, abra uma janela privativa e escolha **Entrar com login de clínica**. A nova clínica usa as credenciais cadastradas e vê apenas seus exames publicados, históricos autorizados e arquivos correspondentes. As contas originais continuam no seletor inicial. A senha das novas contas não é exibida após o cadastro. Proteja as cópias do banco, que agora incluem hashes de acesso.

Execute `node --test tests/cadastro-clinicas.test.mjs` para testar os dois modos com dados fictícios.

## Pesquisas e filtros

- Em **Pets**, a veterinária pode buscar parte do nome do pet, do tutor ou do telefone. A busca acompanha as abas **Ativos**, **Arquivados** e **Obituário**. **Limpar busca** mantém a aba atual.
- Em **Tutores**, pesquise por nome ou telefone. As duas buscas aceitam até 100 caracteres e ignoram acentos e diferenças entre maiúsculas e minúsculas. Para pesquisar um telefone, digite os números com ou sem formatação. Texto misturado com dígitos pesquisa apenas nomes.
- Em **Exames**, escolha **Ultrassom** ou **Raio-X**. Use **Todos** para limpar o filtro. As pendências continuam primeiro para a veterinária. As outras contas só consultam seus próprios exames publicados.

A busca fica na URL e pode aparecer no histórico do navegador. Evite compartilhar endereços com dados pessoais.

## Pets, tutores e prontuários

Somente a conta **Veterinária** administra pets e tutores. As clínicas e os profissionais autônomos continuam consultando os próprios exames publicados e seus arquivos.

1. Em **Tutores**, busque por nome ou telefone. Se o responsável ainda não estiver cadastrado, informe o nome e o telefone fictício e use **Cadastrar tutor**.
2. Abra a ficha do responsável e use **Adicionar pet**. Basta informar o nome do animal. Outra opção é abrir **Pets → Novo pet** e selecionar o tutor. O cadastro abre a ficha do pet sem criar um exame.
3. Em **Pets**, abra a ficha para consultar o histórico ou use **Registrar exame**. Para pets com nomes iguais, confira o número do cadastro e o tutor antes de salvar o pedido.
4. Em **Exames → Novo exame**, o cadastro rápido continua disponível. Na ficha do tutor, **Registrar exame** permite escolher um dos seus pets ou cadastrar outro no mesmo pedido.

No painel de exames, use **Abrir prontuário** para conferir o motivo e os exames anteriores autorizados. Use **Abrir laudo** para consultar o PDF.

O formulário de novo pet protege contra reenvios na mesma sessão. Para cadastrar outro pet com o mesmo nome, abra um novo formulário. Se o formulário expirar, confira a lista de pets antes de tentar novamente.

Execute `node --test tests/pets-tutores.test.mjs` para verificar cadastros independentes, históricos, homônimos, reenvios, permissões, falhas de gravação e reinício com dados fictícios.

### Editar um tutor

Na conta **Veterinária**, abra **Tutores**, selecione o responsável e use **Editar cadastro**. Confira o nome e o telefone e escolha **Salvar alterações** ou **Cancelar**. Os pets permanecem vinculados. Pedidos novos usam o cadastro atualizado e exames anteriores conservam a identificação histórica.

Se outra tela já salvou uma alteração, confira os valores digitados antes de usar **Recarregar cadastro atualizado**. A recarga substitui os campos pelos dados atuais. Se outro tutor já tiver o mesmo nome e telefone, corrija a combinação antes de salvar.

Execute `node --test tests/editar-tutores.test.mjs` para validar a edição com dados fictícios.

### Editar um pet

Na conta **Veterinária**, abra **Pets**, confira o número do cadastro e o tutor e selecione **Editar cadastro**. O nome é obrigatório (até 100 caracteres). Espécie (60), raça (100) e sexo são opcionais. A edição mantém o tutor e o histórico. O cadastro rápido de exames continua disponível sem esses dados.

Informe o nascimento ou uma idade aproximada inteira não negativa em dias, meses ou anos com a data de referência. Use datas reais até hoje, pelo horário de São Paulo. Para trocar de modalidade, limpe a anterior. Deixe os campos em branco se desconhecer a idade. O portal não calcula uma data de nascimento a partir da estimativa.

Use **Salvar alterações** ou **Cancelar**. Em caso de conflito, confira o que digitou antes de escolher **Recarregar cadastro atualizado**. A recarga substitui os valores do formulário pelos salvos. Para testar isoladamente, execute `node --test tests/editar-pets.test.mjs`.

### Situação dos pets

Na conta **Veterinária**, abra **Pets** e escolha **Ativos**, **Arquivados** ou **Obituário**. A ficha do tutor continua mostrando todos os seus pets. Confira nome, número e tutor na ficha antes de confirmar uma mudança.

- **Arquivar pet** bloqueia novos exames. **Reativar pet** volta a permiti-los.
- **Registrar falecimento** exige confirmação explícita. Data e observação (até 500 caracteres) são opcionais. Se desconhecer a data, deixe-a vazia.
- **Corrigir falecimento** exige justificativa (até 500 caracteres) e restaura a situação anterior. Se o pet estava arquivado, continuará arquivado.
- Consulte **Histórico de situações** para ver as alterações, a conta responsável e o horário. Se a ficha mudar em outra sessão, recarregue e confira os dados antes de tentar novamente.

Apenas pets ativos podem receber novos exames. Os exames anteriores continuam disponíveis para conclusão e publicação. Execute `node --test tests/ciclo-vida-pets.test.mjs` para validar os fluxos com dados fictícios.

## Migração cadastral e identificação dos exames

A versão 3 acrescenta o histórico de situações. Pets sem eventos são considerados ativos e nenhum evento é inventado na migração.

A versão 2 acrescenta a tabela opcional de detalhes dos pets sem preencher dados antigos. A Fase 02-B.1 prepara revisões em tutores e animais. A Fase 02-B.2 usa a revisão do tutor ao salvar alterações de nome e telefone. Quando cria um pedido, o servidor guarda os nomes do pet e do tutor e o identificador do responsável na mesma transação do exame. A origem `pedido` indica o momento do pedido. Na primeira migração, a origem `legado` indica os dados disponíveis na implantação, sem garantia de que correspondam ao atendimento original. O horário de captura não é a data de realização.

As fichas e a seleção para um novo exame usam os cadastros atuais. Os cartões de exames, históricos, prontuários, páginas dos laudos e fechamento financeiro, inclusive o PDF regenerado, usam a identificação do exame. Se ela estiver ausente, o exame continua visível com uma indicação de ausência. Reiniciar não reconstrói nomes históricos perdidos. Os documentos armazenados permanecem intactos.

### Atualização segura

1. Pare as gravações, identifique o banco selecionado e preserve a versão anterior do aplicativo. Em demonstração o arquivo é `data/teste.sqlite` junto ao servidor. No piloto confira `VET_DB_PATH`. Exija autorização para operar sobre bancos existentes.
2. Antes de iniciar a versão nova, use os [comandos de backup e restauração](#banco-backup-e-restauração) com os caminhos apropriados. Guarde a cópia protegida também fora do ambiente. Restaure em outro arquivo, nunca sobre o original.
3. Ensaie em ambiente isolado com dados fictícios. Confira `PRAGMA integrity_check` (ok), `PRAGMA foreign_key_check` (nenhuma linha), IDs, vínculos, quantidades, hashes dos anexos, valores e baixas. Compare também após reiniciar. Uma implementação futura em ambiente real requer validação e autorização próprias.
4. Em caso de erro, mantenha o serviço parado e investigue o diagnóstico. Não altere manualmente o marcador de versão. Para reverter, preserve o banco migrado, restaure a cópia anterior em novo destino e confira os dados antes de selecionar a versão antiga com o banco correspondente. Havendo novas gravações, reconcilie-as antes de reverter.

Execute `node --test tests/migracao-cadastral.test.mjs` para os testes de migração, restauração, histórico, permissões, documentos e falhas simuladas. A cada reinício, inclusive em bancos já migrados, o servidor confere a estrutura e os vínculos antes de aceitar requisições. Se detectar uma inconsistência impeditiva, interrompe a abertura sem tentar corrigir os dados. Uma identificação ausente continua sinalizada e não impede a consulta ao exame. Veja os [detalhes de compatibilidade](docs/projeto.md#fundamentos-cadastrais-rf02-fase-02-b1).

## Veterinário solicitante do exame

No novo pedido, **Conta solicitante** define a clínica, a conta do veterinário autônomo ou o atendimento direto ao tutor. **Nome do veterinário solicitante (opcional)** é um dado separado, que não concede acesso nem muda a conta responsável pelo exame.

Somente a conta **Veterinária** pode preencher, corrigir ou limpar esse nome. Para completar um exame antigo, abra o prontuário, informe o nome e use **Salvar veterinário solicitante**. Deixe o campo vazio para limpar. A edição também funciona após publicar o laudo e registrar o recebimento; altera somente o nome, preservando prontuário, histórico, PDFs, imagens, acesso e todos os dados financeiros, inclusive UUID e data da baixa.

O servidor remove espaços das pontas, normaliza os acentos e aceita até **100 caracteres**, sem truncar nomes maiores. Valores duplicados, arquivos no lugar do texto e quebras de linha são recusados. Na migração, exames existentes começam sem nome cadastrado, sem deduzir o profissional pela conta, pelo motivo ou pelo laudo. Um pedido direto ao tutor pode continuar sem veterinário solicitante.

O prontuário e a página do laudo mostram o nome para as contas que já podem consultar o exame; os controles de edição ficam exclusivos da veterinária responsável. A exportação financeira usa esse mesmo campo e mostra **Não cadastrado** quando ele está vazio. Após uma edição, gere outro relatório para obter o nome atualizado; PDFs baixados anteriormente mantêm seu conteúdo.

## Publicação e substituição de PDFs (A03)

Na conta **Veterinária**, abra o prontuário, use **Abrir laudo**, selecione o **PDF corrigido** na seção **Substituir PDF** e confirme. A clínica autorizada abre o PDF corrigido pelo mesmo prontuário e pelo mesmo endereço do arquivo, ao reabri-lo. O exame mantém seus dados, posição na lista e histórico. As imagens anexadas continuam com o mesmo conteúdo e os mesmos links; somente o PDF é trocado. A versão anterior do PDF não fica disponível.

Antes da A03, a primeira publicação aceitava arquivos truncados que a substituição recusava. Agora os dois fluxos usam `validatedPdfBytes(form)`. O servidor exige um único arquivo não vazio com tipo `application/pdf`, cabeçalho de versão reconhecido e marcador final `%%EOF`. Recusa arquivos ausentes, vazios, duplicados, com tipo incorreto ou sem os marcadores esperados. Esses critérios não verificam a estrutura interna completa do PDF nem a autenticidade de assinaturas digitais.

O limite exibido como **25 MB** corresponde a **26.214.400 bytes (25 MiB)** para o corpo inteiro da requisição de upload, incluindo campos, delimitadores, PDF e imagens. Acima do limite, o servidor responde com HTTP 413.

Se a validação ou a gravação inicial falhar, o exame continua pendente e a transação reverte eventuais gravações parciais. Uma falha na substituição preserva o PDF anterior e os anexos. Se a conexão cair depois da gravação, reabra o laudo para conferir o resultado antes de tentar novamente.

Para executar os testes locais, use `node --test tests/substituir-laudo.test.mjs`. Eles iniciam uma cópia temporária do servidor com banco e arquivos fictícios, sem usar `data/teste.sqlite` do projeto. As verificações cobrem rejeição de PDFs inválidos na primeira publicação, reversão em caso de falha ao salvar uma imagem, troca dos bytes por HTTP, histórico e imagens, envio inválido e interrompido, falha de gravação, permissões e HTTP 404 por links diretos de outra clínica.

**Teste no iPad: pendente.** Validar seleção do PDF, envio, reabertura do laudo corrigido e recuperação após perda de conexão. A validação no celular da clínica também permanece pendente.

## Financeiro por clínica e mês

Entre como **Veterinária** e abra **Financeiro**. Escolha a clínica e o mês de realização. Os totais **Total conferido**, **Recebido** e **Em aberto** se referem aos exames realizados no mês selecionado, independentemente da data da baixa ou da publicação do laudo. Um exame de dezembro recebido em janeiro aparece como recebido no fechamento de dezembro. A tela e as ações financeiras são exclusivas da veterinária; clínicas e veterinários autônomos recebem HTTP 404 ao tentar essas rotas.

Todos os exames antigos e os novos pedidos começam **A conferir**, sem valor, data de realização ou baixa presumidos. Essa lista é exibida por clínica, inclui todos os meses, fica fora dos totais e não permite baixa. Abra o prontuário e, em **Financeiro do exame**, informe a data de realização, o valor acordado e a situação confirmada (**Em aberto** ou **Já recebido**). A data de criação do pedido é preservada. Os valores são guardados em centavos inteiros; use vírgula ou ponto decimal, até duas casas e sem separador de milhar. Zero só é considerado quando informado e confirmado.

Para receber parte do mês, marque somente os exames pagos e use **Dar baixa nos selecionados**. Cada exame marcado é quitado integralmente. A validação de todos os IDs, clínica, mês, situação e revisão dos dados acontece no servidor, dentro da mesma transação. Os valores e as datas de realização devem continuar correspondendo aos exibidos quando o formulário foi aberto. Alterar valor ou data em outra requisição invalida o formulário antigo, que recebe HTTP 409 sem baixar nenhum exame; após recarregar a tela, a veterinária pode conferir os dados atuais e enviar novamente. Se qualquer exame for inválido ou uma gravação falhar, nenhuma alteração do lote é mantida. Repetir uma baixa não duplica valores nem altera o estado ou a data dos exames já recebidos; em uma seleção mista, apenas os exames ainda em aberto são atualizados.

A data da baixa é a data em que o recebimento foi registrado no sistema, inclusive na conferência de um exame antigo já recebido. Ela não pretende reconstruir uma data histórica desconhecida de pagamento. Enquanto recebido, o exame fica bloqueado para edição dos dados financeiros. Para corrigir o registro de recebimento, use a ação individual de desfazer baixa descrita abaixo. Prontuário, PDFs, imagens e ordenação dos exames não são modificados pela conferência ou pela baixa.

Execute `node --test` para rodar os testes de Financeiro, substituição de PDF e piloto. Eles usam cópias temporárias do servidor e bancos fictícios, sem alterar o banco do projeto. As suítes removem configurações de piloto herdadas do ambiente dos processos filhos; as duas suítes anteriores escolhem explicitamente o modo demo. A validação do Financeiro no iPad permanece **pendente**, incluindo filtro mensal, conferência, seleção dos exames, baixa e recuperação após perda de conexão.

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

Na revisão de 13/12/2026, o Chrome simulou 390 × 844, 820 × 1180, 1180 × 820 e 1366 × 768. Foram verificados login, navegação, formulários, histórico, prontuário, seleção de anexos, tabela financeira e download do PDF. No celular simulado, a tabela tem rolagem horizontal interna. O ensaio por HTTP cobriu as gravações e a separação de acesso entre perfis.

No celular de desenvolvimento, o responsável já confirmou a edição e a limpeza do nome do solicitante em exame existente e a abertura do PDF financeiro. Faltam o cadastro de novo pedido e o atendimento direto nesse aparelho, além da homologação de ponta a ponta pela veterinária no iPad e pela clínica no celular.

## Piloto remoto restrito (preparado localmente)

Esta entrega prepara o piloto com **somente dados fictícios**, sem criar serviço, contratar hospedagem ou publicar. O `render.yaml` descreve um serviço Node pago, uma instância e disco persistente de 1 GB. O Node fica fixado em 26.14.0; o build usa `npm ci --omit=dev`. Publicação automática e ambientes de preview ficam desativados. A criação inicial e cada deploy manual de um commit específico precisam de aprovação. O uso real na Render ainda não foi validado. Consulte a [referência do Blueprint](https://render.com/docs/blueprint-spec) e as [restrições do disco persistente](https://render.com/docs/disks) antes da criação aprovada; o disco implica uma instância e breve indisponibilidade durante atualizações.

### Configuração e credenciais

O modo **piloto** não usa as credenciais de demonstração. Mantém os IDs `admin` (veterinária responsável) e `ekovet` (clínica piloto), preservando a propriedade dos exames; o nome da clínica é configurável. As contas extras de demonstração não são habilitadas nesse modo. A veterinária pode cadastrar novas clínicas no próprio piloto. Não há cadastro público de contas. Não copie o banco local para o piloto: o serviço começa com um banco separado, alimentado exclusivamente com dados fictícios.

Variáveis do serviço (nenhum segredo deve ser incluído no Git):

| Variável | Finalidade |
| --- | --- |
| `NODE_VERSION` | Runtime fixado no Blueprint. |
| `NODE_ENV` | Ambiente de produção; impede iniciar a demonstração no serviço remoto. |
| `VET_MODE` | Seleção explícita do modo piloto. |
| `VET_PUBLIC_ORIGIN` | Origem HTTPS exata do endereço público, sem caminho, credenciais ou barra final. Obrigatória. |
| `VET_PERSISTENT_DIR` | Ponto de montagem já existente do disco persistente. Obrigatório. |
| `VET_DB_PATH` | Caminho absoluto de um arquivo SQLite diretamente nesse disco. Obrigatório. |
| `VET_CLINIC_NAME` | Rótulo da clínica piloto, até 100 caracteres. Obrigatório. |
| `VET_ADMIN_PASSWORD_HASH` | Hash privado da senha exclusiva da veterinária. Obrigatório. |
| `VET_CLINIC_PASSWORD_HASH` | Hash privado da senha exclusiva da clínica. Obrigatório. |
| `PORT` | Porta interna fornecida pela Render. |

Antes de abrir o banco, o piloto recusa configuração obrigatória ausente, origem sem HTTPS, hash inválido ou da senha antiga, disco inexistente e banco fora do diretório permitido. Não cria um diretório substituto para um disco ausente. `VET_TEST_HOST` e `VET_TEST_PORT` continuam exclusivos do modo demo. No piloto, o servidor escuta internamente em `0.0.0.0` e usa `PORT`; o HTTPS público é terminado pela Render.

No computador, execute **duas vezes**, em uma sessão privada, `node scripts/piloto.mjs credencial`. Cada execução gera uma senha aleatória independente e seu hash scrypt com salt aleatório (N=32768, r=8, p=3). Entregue cada senha somente à pessoa autorizada e configure apenas o hash correspondente como segredo do serviço. Não salve a saída em logs, prints ou arquivos versionados. Nenhuma senha real foi criada nesta entrega. Para trocar uma senha, gere outra credencial, substitua seu hash no serviço e faça um deploy manual aprovado; o reinício invalida as sessões anteriores. A senha pública de demonstração é rejeitada no piloto mesmo se for tentada com uma conta válida.

Os POSTs, incluindo login e saída, exigem `Origin` exatamente igual à origem HTTPS configurada. Origem ausente, `null`, HTTP ou de outro site retorna 403; `Host` e cabeçalhos encaminhados não concedem autorização. Cookies do piloto usam `__Host-`, `Secure`, `HttpOnly`, `SameSite=Strict`, sem `Domain`, e duração de oito horas, também conferida pelo servidor. Sair invalida a sessão. Sessões ficam em memória e se perdem em reinícios; exames e arquivos ficam no banco. O login limita cinco tentativas inválidas por conta em quinze minutos, com limite global de trinta tentativas nesse intervalo e uma verificação scrypt de cada vez. Um bloqueio temporário pode afetar as duas pessoas durante tentativas abusivas.

### Banco, backup e restauração

O SQLite do piloto fica no caminho configurado no disco; PDFs e imagens são BLOBs no mesmo banco. O banco `data/teste.sqlite` do computador não é migrado nem usado pelos testes. Somente o conteúdo sob o ponto de montagem persiste entre deploys na Render; nunca use a pasta do código para o banco remoto.

Faça backup antes de cada atualização manual e ao fim de cada dia de testes:

```sh
node scripts/piloto.mjs backup /var/data/piloto.sqlite /var/data/backups/piloto-DATA-HORA.sqlite
```

Use um nome novo a cada execução. O comando verifica a integridade e usa `VACUUM INTO` para obter uma cópia consistente, inclusive dos dados confirmados no WAL, sem copiar cegamente o arquivo aberto. O destino existente nunca é sobrescrito. Guarde também uma cópia protegida fora do serviço, obtida por SSH/SCP após a geração; mantenha acesso privado e confira sua integridade. O backup no mesmo disco ajuda a operação, mas não protege contra a perda desse disco. A execução diária e a transferência externa são manuais nesta versão.

Teste a restauração em **outro arquivo**, preservando o banco atual:

```sh
node scripts/piloto.mjs restaurar /var/data/backups/piloto-DATA-HORA.sqlite /var/data/restaurado.sqlite
```

O comando verifica a origem e a cópia e recusa sobrescrever um banco existente. Para usar uma restauração no serviço, interrompa os acessos, preserve o banco anterior e selecione o arquivo restaurado por `VET_DB_PATH` em um deploy manual autorizado. Confira cadastros, IDs, histórico, finanças e abertura dos PDFs/imagens antes de liberar o acesso novamente. Os testes locais restauram em um segundo disco fictício, comparam todas as tabelas e os bytes dos anexos e abrem os mesmos links por HTTP. Não há rota pública de backup ou restauração.

### Verificação e roteiro dos aparelhos

Instale com `npm ci` no Node 26.14.0 e rode `node --test`, `node --check server.mjs` e `git diff --check`. A suíte `tests/piloto.test.mjs` cria uma cópia em `.cache/`, usa as dependências do projeto pela resolução normal do Node e simula o disco persistente com banco isolado. Os testes HTTP usam a origem HTTPS fictícia configurada e enviam o cookie manualmente ao servidor interno; isso não substitui a validação do HTTPS e do cookie pelo navegador na Render.

A suíte cobre configuração obrigatória, senha antiga, duas contas iniciais, cookies, origem dos POSTs, expiração, saída, limitação de tentativas, cadastro, publicação, Financeiro, exportação, reinício, backup e restauração. Insere no banco um exame de outro solicitante sem habilitar sua conta: a clínica recebe 404 no prontuário, laudo e arquivos diretos. Um exame próprio ainda não publicado também retorna 404. A veterinária pode administrá-los; a clínica não altera cadastros, laudos ou finanças. Sem sessão, links protegidos retornam 401. As suítes anteriores continuam cobrindo substituição de PDF, histórico, correção de baixa e totais.

Após a publicação remota ser aprovada e executada:

1. **Veterinária no iPad:** entrar pelo HTTPS com sua senha exclusiva; cadastrar “Luna Fictícia”, “Tutor Fictício Ávila”, telefone fictício e “Dra. Lívia Fictícia”, escolhendo a conta da clínica piloto. Reabrir o cadastro e registrar outro exame para verificar o histórico.
2. **Publicar:** anexar `amostras/laudo-ficticio.pdf` e uma imagem fictícia; abrir o prontuário, PDF e imagem. Em outro exame, deixar o laudo sem publicação para verificar a negativa de acesso da clínica. Registrar um atendimento direto ao tutor com PDF fictício para testar outro proprietário sem habilitar contas extras.
3. **Financeiro no iPad:** conferir o primeiro exame em maio/2034 por R$ 25,00, Em aberto. Filtrar clínica e mês; exportar, abrir e salvar o PDF (total 25, recebido 0, em aberto 25). Testar também mês vazio e um relatório de várias páginas; conferir acentos, cabeçalhos e legibilidade.
4. **Clínica no celular:** entrar com sua senha exclusiva, abrir somente seus exames publicados e comparar PDF/imagem. Tentar os links diretos do exame do tutor e dos arquivos, do exame não publicado e do Financeiro: acesso negado, 404. Sair e tentar reabrir um arquivo protegido: exigir novo login. No computador, conferir os códigos HTTP na aba Rede.
5. **Operação remota:** após backup, reinício/deploy manual autorizado deve manter IDs e bytes; login novo deve ser necessário. Ensaiar a restauração em arquivo separado, sem trocar o banco em uso até a conferência.

**Pendentes:** criação/validação na Render, HTTPS e cookies no navegador remoto, backup externo e restauração operacional no serviço, roteiro no iPad e no celular da clínica. Os testes anteriores confirmados no celular de desenvolvimento permanecem registrados acima e não equivalem à validação deste piloto.

## Desenvolvimento com o Codex no VS Code

1. Abra a pasta raiz do projeto em **Arquivo → Abrir Pasta**.
2. Abra o painel **Codex** e peça que ele leia o [AGENTS.md](AGENTS.md), este README e o [contexto do projeto](docs/projeto.md).
3. Revise o plano antes de aprovar as mudanças. Depois, revise o diff e os resultados dos testes no painel **Controle do Código-Fonte**.
4. Autorize commit e push quando estiver satisfeito com a entrega. O Codex deve apresentar no chat um relatório da versão após cada commit.

O repositório é público. Use somente dados fictícios e confira a seleção de arquivos antes de publicar.

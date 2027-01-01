# Contexto do Portal de Exames Veterinários

## Pessoas e rotina

O código é desenvolvido e revisado com o Codex no VS Code. A veterinária responsável vai usar o portal principalmente no iPad, durante uma rotina de exames em clínicas e a domicílio. As clínicas e os veterinários consultam resultados pelo celular. A conexão móvel pode ser instável. A validação do fluxo será feita com uma clínica piloto.

Os pedidos chegam à veterinária responsável por telefone, WhatsApp ou contato da clínica. Ela faz o exame e costuma entregar o laudo em até 12 horas. Ela prepara ultrassons no Laudo Fácil e recebe os PDFs de raio-X em outro fluxo. O portal recebe esses PDFs. Em domicílio, o tutor costuma pagar na hora. Clínicas costumam pagar no início do mês.

## Fluxo e regras confirmadas

- **Tutor e animal.** Nome e telefone identificam o cadastro do tutor. Cada pet pertence a um tutor e pode existir sem exames. O cadastro rápido durante um pedido continua disponível.
- **Pedido e prontuário.** Cada exame entra no histórico do animal e registra o motivo da solicitação. Pode vir de uma clínica, de um veterinário autônomo ou diretamente do tutor. O prontuário mostra o motivo e o histórico autorizado antes de abrir o laudo.
- **Veterinário solicitante.** Nome opcional por exame, separado da conta solicitante que determina o acesso. Somente a veterinária responsável cadastra, corrige ou limpa esse dado, nos pedidos novos ou no prontuário de exames existentes, inclusive publicados e recebidos. O servidor aceita até 100 caracteres sem truncar, remove espaços das pontas e normaliza acentos. Exames antigos começam sem nome, sem inferências. Prontuário e PDF mostram Não cadastrado na ausência do dado. A edição preserva conta proprietária, histórico, arquivos, acesso, valores, datas, totais, revisões financeiras e UUID da baixa.
- **Ordenação atual.** No painel da veterinária responsável, os exames aguardando laudo vêm primeiro, com os pedidos mais recentes no topo de cada grupo. No portal da clínica e do veterinário autônomo, aparecem os exames publicados que cada conta pode acessar, do pedido mais recente ao mais antigo.
- **Acesso.** A veterinária responsável administra o sistema. Cada clínica usa um login compartilhado. Clínicas e autônomos consultam somente os próprios exames publicados. A mesma restrição vale para o histórico exibido e para os arquivos acessados diretamente.
- **Montador de laudos (RF07/RF08).** Somente a veterinária pode preparar um rascunho por exame pendente. As duas modalidades compartilham o editor e o fluxo de geração. A radiografia usa A4 paginado com identificação do paciente, proprietário e requisitante. Cada região tem projeções e descrição próprias. A impressão diagnóstica, a cidade e a data do laudo são manuais. Cada uma das até oito imagens ocupa uma página com identificação, cabeçalho, rodapé e paginação. A escala no PDF preserva as dimensões em pixels, a proporção e a ordem. O ultrassom usa PDFKit em A4 paginado, condições do paciente, campos abdominais independentes, impressão diagnóstica, aviso e identificação profissional configurada privadamente. A série de até 16 imagens mantém a ordem em duas colunas. Assinatura e QR Code têm apenas espaços reservados. A identificação histórica e os dados complementares são copiados para conferência. Não há interpretação clínica automática.
- **Persistência e publicação.** A versão 6 cria `laudo_rascunhos` e `laudo_rascunho_imagens` sem importar documentos anteriores. Na atualização da versão 6 para a 7, a transação reconstrói apenas a tabela de imagens para ampliar a restrição de ordem, mantendo vínculos, posição, tipo e bytes. Os blocos de radiografia ficam no JSON do rascunho ao salvar, sem migração adicional à versão 7. O JSON anterior não sofre conversão. Os achados e a conclusão permanecem em campos próprios, sem classificação automática. Uma transação imediata confere a revisão e substitui o texto e as imagens ordenadas juntos. A prévia e o download exigem a revisão salva vigente e usam a mesma data de geração nos metadados. A publicação manual permanece no fluxo A03, preservando os bytes enviados. Os rascunhos ficam privados e bloqueados após a publicação.
- **Laudo.** Guardar o PDF recebido e aceitar imagens avulsas para visualização ampliada. Somente a veterinária responsável pode substituir o PDF publicado. A correção mantém o prontuário, o histórico de exames, a ordenação e os links existentes. Ao trocar apenas o PDF, as imagens avulsas são preservadas. O envio completo é validado antes da troca em uma transação; falhas de validação, interrupção do upload antes da gravação ou erro na transação preservam o PDF anterior. Se apenas a resposta se perder após a gravação, reabrir o laudo mostra o estado salvo. A veterinária responsável dispensou o histórico de versões anteriores do PDF.
- **Financeiro (RF09).** A veterinária confere valores e datas e recebe por Pix, crédito ou débito. Cada forma gera uma parcela em centavos inteiros. O cálculo compartilhado considera apenas parcelas sem estorno e deriva a situação parcial sem alterar a restrição da tabela de exames. Um valor zero requer quitação explícita. A edição não pode reduzir o valor abaixo do recebido líquido.

- **Fechamento e PDF.** Tela e exportação aplicam os mesmos filtros por clínica, período inclusivo de realização, situação e forma. A forma seleciona exames com parcela ativa correspondente. Cada cobrança aparece uma vez e o detalhamento inclui todas as formas líquidas dos exames selecionados. A conferir fica em lista separada, fora dos totais e do PDF. A identificação histórica continua vinculada ao pedido.

- **Histórico e consistência.** Na versão 5, `recebimentos` registra baixas antigas e novas. `estornos` associa cada parcela corrigida a uma única linha de `correcoes_baixa`, preservando a justificativa. Dados desconhecidos do legado permanecem nulos. A transação imediata verifica revisão, operação e saldo antes de concluir. A baixa em lote permite quitação dos saldos ou distribuição manual de um total. A gravação é integral. A cada recebimento ou estorno, a revisão avança. O reenvio de um estorno concluído mantém a justificativa original.

## Estado atual

A correção A03 foi recuperada e validada localmente em dezembro de 2026 a partir da base `112afe3`. O [guia de execução local](../README.md#execução-local) descreve a instalação e os testes com dados fictícios.

### Funcionalidades disponíveis

- **Veterinária** — Cadastro e busca de tutores, cadastro independente e consulta de pets, reutilização de animais, pedidos de ultrassom e raio-X, identificação opcional do veterinário solicitante, prontuário, histórico, publicação de PDF e imagens e substituição do PDF.
- **Clínicas e autônomos** — Consulta dos próprios exames publicados, com histórico autorizado e acesso aos respectivos arquivos. O modo local começa com quatro contas. O piloto começa com a veterinária e uma clínica.
- **Atendimento direto** — A veterinária pode registrar o pedido e publicar o laudo. O tutor não tem login.
- **Financeiro da veterinária** — Conferência, fechamento por clínica e mês de realização, baixa de um ou mais exames, correção individual com histórico e exportação mensal em PDF.

### Validação local da A03

A primeira publicação aceitava PDFs truncados. Os dois fluxos agora compartilham a [validação de upload](../README.md#publicação-e-substituição-de-pdfs-a03). O limite de 25 MB abrange todo o corpo da requisição. A verificação dos marcadores do PDF não garante a integridade estrutural completa nem autentica assinaturas digitais.

A suíte passou de 61 para 63 testes. As duas regressões adicionais confirmam que um PDF inválido acompanhado de imagem mantém o exame pendente sem anexos e que uma falha ao gravar a imagem reverte também a inclusão do PDF e a publicação. Os 63 testes passaram em ambiente local isolado.

### Homologação e próximos passos

1. Validar no iPad os anexos, a edição do solicitante, a baixa e sua correção, o PDF de várias páginas e a retomada após perda de conexão.
2. Conferir no celular da clínica os resultados publicados e as negativas por link direto. A revisão no Chrome em quatro dimensões e os testes HTTP não substituem os aparelhos físicos.
3. Após autorização específica, validar o piloto remoto com dados fictícios, HTTPS, cookies, persistência, backup externo e restauração. O uso profissional com dados reais segue sem homologação.

### Identidade visual do login (RF01)

A tela de entrada usa a [marca local opcional](../README.md#marca-local-da-animagem), com alternativa em texto. A primeira etapa visual abrangeu o acesso e as mensagens de autenticação. A avaliação da cliente está pendente. O arquivo comercial fica fora da distribuição pública.

### Harmonização visual (RF01-B)

A função `page()` centraliza as cores, o foco e os componentes visuais compartilhados pelos perfis. A interface interna usa roxo profundo e principal, lilás para detalhes, lavanda, branco e grafite. A navegação indica a área ativa, os cartões identificam as modalidades em texto e a tabela financeira tem rolagem interna acessível pelo teclado. O login mantém sua composição, e a mudança se limita à interface HTML. Os PDFs permanecem com a apresentação anterior.

A validação em navegador com dados fictícios inclui contraste da paleta, teclado e larguras reduzidas equivalentes a zoom de 200%. A confirmação em aparelhos físicos e a avaliação pela cliente permanecem pendentes.

### Pets e Tutores (RF02, Fase 02-A)

A navegação administrativa oferece Exames, Pets, Tutores e Financeiro. A veterinária pode [cadastrar um pet](../README.md#pets-tutores-e-prontuários) pela aba Pets ou pela ficha do tutor. O servidor valida o responsável por `tutores.id` e grava `animais.tutor_id`, o nome e o telefone do responsável a partir da mesma linha. A Fase 02-A não exigiu migração. O vínculo entre `exames.animal` e `animais.id` mantém históricos independentes mesmo para homônimos.

O cadastro independente usa uma chave por formulário. A sessão mantém os últimos 64 formulários, incluindo o resultado dos envios concluídos. Repetir um envio idêntico abre o mesmo pet. Uma chave já usada com dados diferentes, expirada ou de outra sessão gera HTTP 409. A proteção não identifica cadastros repetidos enviados por formulários distintos. Pedidos com tutor e animal incompatíveis são recusados antes da gravação.

A suíte de pets acrescenta 11 subtestes e um teste principal aos 66 anteriores. A homologação em aparelhos físicos está pendente.

### Fundamentos cadastrais (RF02, Fase 02-B.1)

Antes de aceitar requisições, o servidor ativa as chaves estrangeiras e executa a inicialização em uma transação `BEGIN IMMEDIATE`. Bancos novos e bases anteriores com `PRAGMA user_version = 0` passam pelas versões 1 e 2 antes das versões 3, 4, 5, 6 e 7. Bancos nas versões 1 a 6 avançam sem repetir a captura. Em cada inicialização o servidor confere as treze tabelas da aplicação e a unicidade da baixa, executa `foreign_key_check` e verifica responsáveis atuais, revisões cadastrais e identificações existentes. Essas verificações podem percorrer registros e índices, sem carregar o conteúdo dos anexos. Um animal sem tutor ou um vínculo histórico com outro responsável interrompe a inicialização. Os nomes históricos podem diferir dos atuais. Versões desconhecidas, migrações parciais ou definições incompatíveis interrompem a inicialização. Consulte o [procedimento de backup e reversão](../README.md#atualização-segura).

- `tutores.cadastro_revisao` e `animais.cadastro_revisao` são inteiros não negativos, obrigatórios, iniciados em zero. A revisão do tutor controla a edição concorrente. A do animal permanece reservada. A unicidade de nome e telefone permanece.
- A comparação das declarações SQL preserva os valores literais e ignora espaços, comentários e diferenças entre maiúsculas e minúsculas nas palavras-chave. Aceita as definições previstas pelo projeto, inclusive o formato financeiro antigo testado. Uma estrutura personalizada pode exigir revisão mesmo que seja equivalente. Não há reparo automático de dados inconsistentes.
- `tutores` fornece o nome e o telefone atuais. A criação do animal mantém as cópias em `animais` no mesmo comando. Antes da captura de legado, a migração confere os responsáveis e os dados redundantes. Vínculos ausentes, pares ambíguos ou divergências interrompem a transação sem tentar corrigir cadastros. Bancos anteriores à coluna `tutor_id` seguem a conversão original por par nome e telefone quando ainda não há tutores.
- `exame_identificacao` guarda uma linha por exame, com `exame_id` como chave primária, `tutor_id`, `animal_nome`, `tutor_nome`, `capturado_em` em UTC e `origem`. O animal é obtido por `exames.animal`. Não há cópia de telefone. A captura de `legado` registra apenas o que estava disponível na migração. A de `pedido` consulta os cadastros oficiais na transação de criação. Nenhuma das duas confirma dados clínicos de emissão de laudo.
- A consulta compartilhada dos exames utiliza `LEFT JOIN` e sinaliza identificações ausentes, inclusive no Financeiro. Uma gravação externa ao servidor pode deixar um exame sem identificação. Não há preenchimento retroativo na reinicialização nem retificação nesta fase. Índices por `animais(tutor_id)` e `exames(animal)` apoiam a ficha do tutor e o histórico do animal quando ainda não há cobertura equivalente.

A suíte cadastral usa o esquema fictício de `230bad5`, compara registros, documentos e fechamento, simula alterações posteriores diretamente na cópia de teste e verifica reversão, restauração e reinício. A validação local não homologa produção.

### Edição de tutores (RF02, Fase 02-B.2)

Somente a veterinária acessa a ficha de edição e salva pelo endereço `/tutores/:id/editar`. Nome e telefone são obrigatórios, com limites de 100 e 30 caracteres. A combinação exata que pertence a outro tutor e uma revisão desatualizada retornam HTTP 409. Tutores diferentes podem compartilhar um telefone ou ter nomes iguais.

O servidor verifica a revisão dentro de uma transação `BEGIN IMMEDIATE`. Ao mudar o cadastro, incrementa a revisão do tutor e atualiza as cópias de nome e telefone em todos os animais vinculados pelo mesmo `tutor_id`. Um envio sem mudanças mantém a revisão. Falhas revertem a operação inteira. A edição preserva os vínculos, as identificações históricas, os anexos e as movimentações financeiras.

### Edição de pets (RF02, Fase 02-B.3)

A versão 2 acrescenta `animal_detalhes`, com `animal_id` como chave primária e estrangeira para `animais(id)`. A ausência da linha indica detalhes desconhecidos. A migração não altera a estrutura de `animais`. Se a tabela já existir antes da versão 2 ou faltar na versão 2, a abertura falha sem recriá-la.

Somente a veterinária pode consultar o formulário e salvar. O servidor verifica `cadastro_revisao` e grava nome e detalhes em uma transação `BEGIN IMMEDIATE`. Uma alteração efetiva incrementa a revisão uma vez. Conflitos retornam HTTP 409. Nascimento e estimativa são exclusivos. A estimativa preserva quantidade, unidade e data de referência, sem inferir nascimento. Os detalhes representam o cadastro atual e não integram os snapshots históricos. O tutor, os documentos e o financeiro permanecem intactos.

### Ciclo de vida dos pets (RF02, Fase 02-C)

A versão 3 cria `animal_situacao_historico` com chave estrangeira para o pet e índice por animal e ID decrescente. A situação é a do maior ID de evento do pet, independentemente do horário. Sem eventos vale ativo. Cada transição registra origem, destino, ação, conta autenticada e horário UTC, exibido no fuso de São Paulo. A data opcional de falecimento é distinta do horário do registro. Gatilhos impedem atualização e exclusão dos eventos. A abertura valida a estrutura e a continuidade da sequência.

Só a veterinária pode arquivar, reativar, registrar falecimento ou corrigir um lançamento incorreto. A correção adiciona um evento justificado com o estado anterior ao falecimento. A verificação de situação e revisão, o incremento de `cadastro_revisao` e a inclusão do evento ocorrem em uma transação `BEGIN IMMEDIATE`. Conflitos retornam HTTP 409. Falhas revertem a operação inteira.

O formulário de exames só oferece pets ativos. O servidor verifica a situação dentro da transação do pedido. A restrição não se aplica à conclusão e à publicação de pedidos existentes. O histórico permanece vinculado ao pet e os snapshots de exames não são alterados.

### Pesquisas e filtros (Fase 03)

A pesquisa por GET usa `busca` em Pets e Tutores. O servidor restringe essas rotas à veterinária e combina a situação vigente do pet com a pesquisa. Funções SQLite registradas na conexão normalizam nomes e telefones para comparação parcial literal com parâmetros vinculados. Apenas entradas com dígitos e caracteres de formatação telefônica podem pesquisar o telefone. A normalização não altera os cadastros e pode exigir varredura das linhas em bases maiores.

No painel, `tipo` aceita Todos, Ultrassom e Raio-X. A consulta mantém a restrição de publicação e conta solicitante para perfis externos, independentemente da modalidade. O filtro não modifica prontuários ou o Financeiro. A pesquisa não exige migração.

### Cadastro de clínicas (Fase 04)

O SQLite versão 4 acrescenta a tabela `clinicas` vazia. Nenhum exame gera uma conta. As contas originais permanecem nas configurações de cada modo. A tabela guarda nome, ambiente, criação em UTC, login único normalizado, identificador aleatório estável e hash scrypt com salt individual. A abertura recusa ambiente divergente ou estrutura inválida. A senha de demonstração não autentica novas clínicas.

Somente a veterinária cadastra e lista clínicas. A transação verifica colisões e insere o cadastro. Após o commit, o processo atualiza os seletores de pedidos e do Financeiro. Ao reiniciar, reconstrói a lista pelo banco. A sessão usa o ID interno. A autorização de leitura continua exigindo publicação e correspondência exata da conta solicitante para cada exame, inclusive histórico e arquivos. O acesso digitado não lista clínicas, limita tentativas e usa mensagem genérica para credenciais incorretas.

### Evolução planejada da Animagem 2.0

O plano prevê dois modelos de laudo, assinatura em plataforma externa e acesso confidencial do tutor ao documento publicado por QR Code. O Financeiro permanece exclusivo da veterinária.

## Piloto remoto com dados fictícios

O piloto está preparado localmente para uma veterinária responsável e uma clínica, com banco exclusivo e somente dados fictícios. A demonstração local mantém suas quatro contas e o banco existente; o modo piloto habilita inicialmente `admin` e `ekovet`, sem cadastro público de contas. Os identificadores são estáveis para preservar os vínculos de propriedade dos exames; o rótulo da clínica é configurável. Os demais perfis permanecem no produto e nos testes de demonstração, sem login habilitado no piloto.

Cada uma das duas pessoas recebe uma senha independente, gerada no computador, e o serviço recebe somente hashes scrypt com salt aleatório em configuração privada. A senha pública de demonstração não vale no piloto. Configuração obrigatória ausente, origem sem HTTPS, hash inválido ou da senha antiga e caminho de banco fora do disco impedem a inicialização. O piloto valida a origem HTTPS configurada em todos os POSTs, inclusive login e saída; não confia em cabeçalhos de proxy para autorizar a operação. Cookies são restritos ao host, Secure, HttpOnly e SameSite=Strict; sessões expiram em oito horas ou ao sair/reiniciar, e tentativas de login são limitadas.

O recorte de hospedagem é uma instância Node 26.14.0 na Render, HTTPS gerenciado e disco persistente, sem publicação automática nem previews. PDFs e imagens continuam no SQLite, preservando a consulta e as regras de autorização existentes. O disco precisa estar montado antes da inicialização; o banco local não é copiado automaticamente. A criação do serviço, a contratação, o commit, o push e cada deploy dependem de aprovação específica.

A operação exige cópia SQLite consistente antes das atualizações e ao fim dos dias de teste, com cópia protegida fora do serviço. Backup e restauração verificam integridade e nunca sobrescrevem destinos existentes. Restaurar primeiro em outro arquivo permite conferir exames, IDs, histórico, finanças e bytes dos anexos antes de selecionar esse banco para uso. O roteiro operacional completo está no README; backups e transferência externa são manuais neste recorte.

Os testes locais do piloto usam duas contas e inserem diretamente no banco fictício um exame de outro solicitante, sem habilitar sua conta. A clínica deve receber 404 nos links de prontuário, laudo e arquivos desse exame e dos próprios ainda não publicados. Ela consulta apenas seus publicados e não administra cadastros ou finanças. A veterinária mantém administração, publicação e exportação financeira. Sem autenticação, os links protegidos recebem 401. O reinício e a restauração isolada devem preservar os registros e os bytes dos anexos.

A implantação e a validação real na Render continuam **pendentes**, incluindo HTTPS/cookies no navegador, backup externo e recuperação operacional. O iPad e o celular da clínica também continuam **pendentes**: cadastrar pedido fictício, publicar PDF e imagem, consultar pela clínica, negar links de outro solicitante, conferir e exportar o fechamento mensal, abrir e salvar o PDF. A validação local por HTTP não é uma validação nesses aparelhos.

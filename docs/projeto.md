# Contexto do Portal de Exames Veterinários

## Pessoas e rotina

O código é desenvolvido e revisado com o Codex no VS Code. A veterinária responsável vai usar o portal principalmente no iPad, durante uma rotina de exames em clínicas e a domicílio. As clínicas e os veterinários consultam resultados pelo celular. A conexão móvel pode ser instável. A validação do fluxo será feita com uma clínica piloto.

Os pedidos chegam à veterinária responsável por telefone, WhatsApp ou contato da clínica. Ela faz o exame e costuma entregar o laudo em até 12 horas. Ela prepara ultrassons no Laudo Fácil e recebe os PDFs de raio-X em outro fluxo. O portal recebe esses PDFs. Em domicílio, o tutor costuma pagar na hora. Clínicas costumam pagar no início do mês.

## Fluxo e regras confirmadas

- **Tutor e animal.** Nome e telefone bastam para abrir o cadastro do tutor. O cadastro do animal é reutilizável e pode ser complementado. Os campos levantados incluem CPF e endereço do tutor, além de idade, raça, sexo e cor do animal.
- **Pedido e prontuário.** Cada exame entra no histórico do animal e registra o motivo da solicitação. Pode vir de uma clínica, de um veterinário autônomo ou diretamente do tutor. O prontuário mostra o motivo e o histórico autorizado antes de abrir o laudo.
- **Ordenação atual.** No painel da veterinária responsável, os exames aguardando laudo vêm primeiro, com os pedidos mais recentes no topo de cada grupo. No portal da clínica e do veterinário autônomo, aparecem os exames publicados que cada conta pode acessar, do pedido mais recente ao mais antigo.
- **Acesso.** A veterinária responsável administra o sistema. Cada clínica tem um login compartilhado, com acesso aos laudos e valores da própria clínica. O veterinário autônomo vê os exames que solicitou. O tutor recebe o PDF sem precisar de login. A propriedade do exame determina o acesso a seus arquivos e ao histórico exibido.
- **Laudo.** Guardar o PDF recebido e aceitar imagens avulsas para visualização ampliada. Somente a veterinária responsável pode substituir o PDF publicado. A correção mantém o prontuário, o histórico de exames, a ordenação e os links existentes. Ao trocar apenas o PDF, as imagens avulsas são preservadas. O envio completo é validado antes da troca em uma transação; falhas de validação, interrupção do upload antes da gravação ou erro na transação preservam o PDF anterior. Se apenas a resposta se perder após a gravação, reabrir o laudo mostra o estado salvo. A veterinária responsável dispensou o histórico de versões anteriores do PDF.
- **Entrega.** Ao publicar, enviar o PDF pelo WhatsApp ao tutor e ao veterinário solicitante, quando houver. Manter o resultado no portal. A proposta técnica é acompanhar separadamente a publicação e o envio para cada destinatário.
- **Financeiro.** Registrar gastos, acompanhar recebidos e pendentes e consultar o fechamento por clínica e veterinário. Consultar na tela e baixar a relação mensal em PDF com data, tutor e veterinário solicitante, quando houver. Dar baixa em lote nos exames pagos e manter os demais em aberto. A data do exame como base do fechamento é a proposta atual.

## Estado inicial e sequência

O protótipo usa Node.js e SQLite local. Já oferece contas de demonstração, cadastro e busca de tutor, vínculo com animais, pedidos, prontuário, histórico, envio de PDF e imagens ao portal, substituição do PDF publicado pela veterinária responsável e consulta por conta autorizada. O histórico é alimentado por novos exames cadastrados para o mesmo animal.

O teste de substituição de PDF no iPad está pendente, assim como a validação no celular com a clínica piloto. As próximas etapas incluem o envio pelo WhatsApp e o financeiro. Prescrição, editor de laudos, modelos próprios e IA ficaram no levantamento inicial. Seu escopo para implementação ainda precisa ser decidido.

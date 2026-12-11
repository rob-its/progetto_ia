## strumento necessario per il progetto
api per fare query in sola lettura su un database. come vengono immessi i dati nel database non importa.
gli endpoint e lo schema delle chiamate e delle risposte è uguale per tutti i clienti.
in questo esempio, la sorgente dei dati ha la stessa struttura per tutti.
i dati nel database sono dei clienti.
ciascuna istanza del database contiene i dati di un singolo cliente e, volendo, può essere gestita dal cliente.
ciascuna istanza dell'api ha la propria istanza del database.

## stack tecnologico
non importa, ma con docker.

## progetto
creare un'infrastruttura che abbia un core che gestisce il login e i plugin.
senza login non si vede niente. non è un servizio pubblico.
il login ha 2 utenti: user normale per vedere il contenuto, admin (noi) per gestire i plugin per i vari clienti.
il core deve stabilire delle regole che i plugin devono rispettare.
i plugin usano un sdk per comunicare con il core.
il plugin è un'interfaccia web che fa chiamate all'api di cui sopra e riceve i dati.
l'obiettivo è avere n plugin che fanno n cose diverse man con un unico login per ciascun cliente.
non tutti i clienti hanno gli stessi plugin attivi.
i server su cui questo servizio gira è gestito da noi, ma ce n'è un'istanza per ogni cliente.

## piattaforma per gestire plugin
i plugin possono essere configurati per impostare url per le query diversi per ogni cliente.
deve essere possibile aggiornare i plugin dei clienti in una volta sola.
i server della piattaforma sono gestiti da noi e ne esiste un'istanza sola.

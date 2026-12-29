# Demo pemulihan log sintetis

Jalankan dari folder ini dengan Node.js. Demo hanya memakai modul bawaan dan memori proses. Tidak perlu menyiapkan berkas log, mengunggah data atau memasang dependensi.

~~~sh
node demo.mjs
node demo.mjs 60 62
node demo.mjs --uji
~~~

Perintah pertama menampilkan peta ringkas dari log 121 baris. Perintah kedua membuka tiga baris termasuk galat di tengah. Perintah ketiga memeriksa pemulihan byte, akhir baris, BOM, teks non-ASCII, versi salah, salinan rusak dan rentang tidak sah.

Peta contoh mengenali penanda ERROR. Pencarian penanda ini hanya membantu navigasi log. Tidak ada penilaian izin atau interpretasi keputusan di sini. Seluruh log asli disimpan sebagai byte di memori dan hilang setelah proses berakhir. Setiap perintah membangun ulang contoh yang sama. Demo tidak mengukur biaya model atau mengimplementasikan CLI untuk berkas pengguna.

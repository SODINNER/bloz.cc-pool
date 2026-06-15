@echo off
:: install.bat — one-liner installer for the BlockZero pool miner on Windows (CMD).
::
:: Usage (CMD):
::
::     curl -L https://pool.bloz.cc/install.bat -o %TEMP%\bz-install.bat && set "ADDRESS=bz1qYOURADDRESS" && %TEMP%\bz-install.bat
::
:: Or without ADDRESS (sponsor mode — rewards go to the pool operator):
::
::     curl -L https://pool.bloz.cc/install.bat -o %TEMP%\bz-install.bat && %TEMP%\bz-install.bat
::
:: This wrapper just hands off to install.ps1 with the relevant env vars set.
::
:: Env vars (all optional):
::   ADDRESS, WORKER, MODE, THREADS, POOL    same as install.ps1

setlocal

if not "%ADDRESS%"=="" set "PS_ENV=$env:ADDRESS='%ADDRESS%'; "
if not "%WORKER%"==""  set "PS_ENV=%PS_ENV%$env:WORKER='%WORKER%'; "
if not "%MODE%"==""    set "PS_ENV=%PS_ENV%$env:MODE='%MODE%'; "
if not "%THREADS%"=="" set "PS_ENV=%PS_ENV%$env:THREADS='%THREADS%'; "
if not "%POOL%"==""    set "PS_ENV=%PS_ENV%$env:POOL='%POOL%'; "

powershell -NoProfile -ExecutionPolicy Bypass -Command "%PS_ENV%irm https://pool.bloz.cc/install.ps1 | iex"
